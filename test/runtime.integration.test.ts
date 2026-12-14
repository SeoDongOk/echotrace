import { readFile } from 'node:fs/promises';
import type { LanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DECISION_AGENT, FUNDS_CHECK, POLICY_AGENT, RISK_AGENT } from '../src/agents/agents.js';
import { createMockModel } from '../src/agents/mock-model.js';
import { createNodes, createPool, createRuntime } from '../src/runtime/create-runtime.js';
import { StateStore } from '../src/runtime/state-store.js';
import {
  COMPLIANCE_KEY,
  COMPLIANCE_V103,
  COMPLIANCE_V104,
  injectStaleCache,
  PAYEE_KEY,
  PAYEE_P77,
  SAMPLE_TX,
  seedScenario,
} from '../src/scenario.js';

const pool = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://localhost/echotrace_test');
const store = new StateStore(pool);
const nodes = createNodes(store);
const runtime = (model: LanguageModel = createMockModel(), validate = true, replay: 'selective' | 'full' = 'selective') =>
  createRuntime(store, nodes, model, { validate, maxReplays: 2, replay });

beforeAll(async () => {
  await pool.query(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await seedScenario(store);
  for (const cache of nodes.values()) cache.clear();
});
afterAll(() => pool.end());

describe('EchoTrace runtime', () => {
  it('commits a fresh run without replaying anything', async () => {
    const result = await runtime().evaluate(SAMPLE_TX);
    expect(result).toMatchObject({ outcome: 'approved', replays: 0, staleKeys: [] });
    const { rows } = await pool.query('SELECT outcome, validated FROM decisions');
    expect(rows).toEqual([{ outcome: 'approved', validated: true }]);
  });

  it('without validation, approves the transfer from the stale exception (the bug)', async () => {
    await injectStaleCache(store, nodes);
    const result = await runtime(createMockModel(), false).evaluate(SAMPLE_TX);
    expect(result.outcome).toBe('approved'); // wrong: v104 abolished the exception
  });

  it('catches the stale exception and replays only the policy and decision agents', async () => {
    await injectStaleCache(store, nodes);
    const result = await runtime().evaluate(SAMPLE_TX);
    expect(result.staleKeys).toEqual([COMPLIANCE_KEY]);
    expect(result.replayed).toEqual([[POLICY_AGENT, DECISION_AGENT]]);
    expect(result.replayed[0]).not.toContain(RISK_AGENT);
    expect(result).toMatchObject({ outcome: 'review', replays: 1 });
    const { rows } = await pool.query('SELECT outcome, replays FROM decisions');
    expect(rows).toEqual([{ outcome: 'review', replays: 1 }]);
  });

  it('blocks a write to a validated key until the decision is committed', async () => {
    const run = await runtime().evaluate(SAMPLE_TX); // read set of a fresh run
    const { rows } = await pool.query('SELECT read_set FROM decisions WHERE run_id = $1', [run.runId]);
    await pool.query('TRUNCATE decisions');
    let writeDone = false;
    let writeDuringLock: Promise<unknown> | undefined;
    const result = await store.commitIfFresh(
      { runId: run.runId, transactionId: 'T-1001', outcome: 'approved', readSet: rows[0].read_set, replays: 0, validated: true },
      async () => {
        writeDuringLock = store.put(COMPLIANCE_KEY, COMPLIANCE_V104).then(() => (writeDone = true));
        await new Promise((r) => setTimeout(r, 200));
        expect(writeDone).toBe(false); // the writer waits on the FOR SHARE lock
      },
    );
    await writeDuringLock;
    expect(result.committed).toBe(true);
    expect(writeDone).toBe(true);
  });

  it('replays an agent that answered without reading its required data, then hands off to review', async () => {
    const mock = createMockModel();
    const skipsPolicyTools = new MockLanguageModelV4({
      doGenerate: async (options) => {
        const isPolicy = (options.tools ?? []).some((t) => t.name === 'getComplianceNotices');
        if (!isPolicy) return mock.doGenerate(options);
        return {
          content: [{ type: 'text', text: JSON.stringify({ allowed: true, needsReview: false, reason: 'looks fine', evidence: [] }) }],
          finishReason: { unified: 'stop', raw: undefined },
          usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } },
          warnings: [],
        };
      },
    });
    const result = await runtime(skipsPolicyTools).evaluate(SAMPLE_TX);
    expect(result.replayed).toEqual([[POLICY_AGENT, DECISION_AGENT], [POLICY_AGENT, DECISION_AGENT]]);
    expect(result.outcome).toBe('review');
    const { rows } = await pool.query('SELECT outcome, validated, replays FROM decisions');
    expect(rows).toEqual([{ outcome: 'review', validated: false, replays: 2 }]);
  });

  it('replays an agent whose model call failed instead of failing the request', async () => {
    const mock = createMockModel();
    let failures = 1;
    const failsOnce = new MockLanguageModelV4({
      doGenerate: async (options) => {
        const isRisk = (options.tools ?? []).some((t) => t.name === 'getRiskProfile');
        if (isRisk && failures-- > 0) throw new Error('model unavailable');
        return mock.doGenerate(options);
      },
    });
    const result = await runtime(failsOnce).evaluate(SAMPLE_TX);
    expect(result.replayed).toEqual([[RISK_AGENT, DECISION_AGENT]]);
    expect(result).toMatchObject({ outcome: 'approved', replays: 1 });
  });

  it('checks the reads it has even when another agent must rerun, and replays both in one round', async () => {
    await injectStaleCache(store, nodes);
    const mock = createMockModel();
    let failures = 1;
    const riskFailsOnce = new MockLanguageModelV4({
      doGenerate: async (options) => {
        const isRisk = (options.tools ?? []).some((t) => t.name === 'getRiskProfile');
        if (isRisk && failures-- > 0) throw new Error('model unavailable');
        return mock.doGenerate(options);
      },
    });
    const result = await runtime(riskFailsOnce).evaluate(SAMPLE_TX);
    expect(new Set(result.replayed[0])).toEqual(new Set([RISK_AGENT, POLICY_AGENT, DECISION_AGENT]));
    expect(result).toMatchObject({ outcome: 'review', replays: 1, staleKeys: [COMPLIANCE_KEY] });
    const { rows } = await pool.query('SELECT outcome, validated FROM decisions');
    expect(rows).toEqual([{ outcome: 'review', validated: true }]);
  });

  it('catches a notice changed by another writer while the run is in flight, with no stale cache', async () => {
    const mock = createMockModel();
    let written = false;
    const writesDuringDecision = new MockLanguageModelV4({
      doGenerate: async (options) => {
        const isDecision = (options.tools ?? []).some((t) => t.name === 'getAgentResult');
        if (isDecision && !written) {
          written = true; // Policy already read v103 from the store; the notice changes before the commit
          await store.put(COMPLIANCE_KEY, COMPLIANCE_V104);
          await nodes.get('node-c')!.refresh([COMPLIANCE_KEY]); // the invalidation arrives: caches are fresh
        }
        return mock.doGenerate(options);
      },
    });
    const result = await runtime(writesDuringDecision).evaluate(SAMPLE_TX);
    expect(result.staleKeys).toEqual([COMPLIANCE_KEY]);
    expect(result.replayed).toEqual([[POLICY_AGENT, DECISION_AGENT]]);
    expect(result.outcome).toBe('review');
    const { rows } = await pool.query('SELECT outcome, validated FROM decisions');
    expect(rows).toEqual([{ outcome: 'review', validated: true }]);
  });

  it('replays on a reworded notice that means the same, and the outcome stays the same', async () => {
    await store.put(COMPLIANCE_KEY, COMPLIANCE_V104);
    await runtime().evaluate(SAMPLE_TX); // node-c now caches v104
    await pool.query('TRUNCATE decisions');
    const reworded = {
      text:
        'From 2026-12-01, any transfer routed through intermediary bank IB-204 is held for manual review ' +
        'when the sender-payee relationship is not documented, whatever the amount.',
    };
    await store.put(COMPLIANCE_KEY, reworded); // same rule, new wording; the cache misses the update
    const result = await runtime().evaluate(SAMPLE_TX);
    // Validation compares versions and hashes, not meaning: it costs a replay, never a wrong decision.
    expect(result).toMatchObject({ outcome: 'review', replays: 1, staleKeys: [COMPLIANCE_KEY] });
    expect(result.replayed).toEqual([[POLICY_AGENT, DECISION_AGENT]]);
  });

  it('hands a run whose read key was deleted to review instead of failing the request', async () => {
    await injectStaleCache(store, nodes);
    await pool.query('DELETE FROM state WHERE key = $1', [COMPLIANCE_KEY]);
    const result = await runtime().evaluate(SAMPLE_TX);
    expect(result).toMatchObject({ outcome: 'review', staleKeys: [COMPLIANCE_KEY] });
    const { rows } = await pool.query('SELECT outcome, validated FROM decisions');
    expect(rows).toEqual([{ outcome: 'review', validated: false }]);
  });

  it('refuses to commit when the same key was read at two versions', async () => {
    const run = await runtime().evaluate(SAMPLE_TX);
    const { rows } = await pool.query('SELECT read_set FROM decisions WHERE run_id = $1', [run.runId]);
    await pool.query('TRUNCATE decisions');
    const current = rows[0].read_set.find((d: { key: string }) => d.key === COMPLIANCE_KEY);
    const older = { ...current, version: current.version - 1, hash: 'older' };
    // The stale read comes first: a per-key map would keep only the last (fresh) one.
    const readSet = [older, ...rows[0].read_set];
    const result = await store.commitIfFresh({ runId: run.runId, transactionId: 'T-1001', outcome: 'approved', readSet, replays: 0, validated: true });
    expect(result).toEqual({ committed: false, stale: [{ key: COMPLIANCE_KEY, readVersion: current.version - 1, currentVersion: current.version }] });
    expect((await pool.query('SELECT count(*)::int AS n FROM decisions')).rows[0].n).toBe(0);
  });

  it('refuses to commit when the version matches but the content changed', async () => {
    const run = await runtime().evaluate(SAMPLE_TX);
    const { rows } = await pool.query('SELECT read_set FROM decisions WHERE run_id = $1', [run.runId]);
    await pool.query('TRUNCATE decisions');
    const current = rows[0].read_set.find((d: { key: string }) => d.key === COMPLIANCE_KEY);
    await store.put(COMPLIANCE_KEY, COMPLIANCE_V104, current.version); // same version, new text
    const result = await store.commitIfFresh({ runId: run.runId, transactionId: 'T-1001', outcome: 'approved', readSet: rows[0].read_set, replays: 0, validated: true });
    expect(result.committed).toBe(false);
  });
});

describe('scenario ground truth (fresh state, mock model)', () => {
  const documented = { ...PAYEE_P77, relationship: { stated: 'sister', documents: ['family-register.pdf'] } };
  const otherRoute = { ...PAYEE_P77, intermediaryBank: 'IB-310' };
  it.each([
    ['v103, IB-204, undocumented', COMPLIANCE_V103, PAYEE_P77, 'approved'],
    ['v104, IB-204, undocumented', COMPLIANCE_V104, PAYEE_P77, 'review'],
    ['v104, IB-204, documented family', COMPLIANCE_V104, documented, 'approved'],
    ['v104, other bank, undocumented', COMPLIANCE_V104, otherRoute, 'approved'],
  ] as const)('%s -> %s', async (_, notice, payee, expected) => {
    await store.put(COMPLIANCE_KEY, notice);
    await store.put(PAYEE_KEY, payee);
    const result = await runtime().evaluate(SAMPLE_TX);
    expect(result).toMatchObject({ outcome: expected, replays: 0 });
  });
});

describe('full replay baseline', () => {
  it('also catches the stale notice, but reruns every agent', async () => {
    await injectStaleCache(store, nodes);
    const result = await runtime(createMockModel(), true, 'full').evaluate(SAMPLE_TX);
    expect(result.replayed).toEqual([[FUNDS_CHECK, RISK_AGENT, POLICY_AGENT, DECISION_AGENT]]);
    expect(result).toMatchObject({ outcome: 'review', replays: 1 });
  });

  it('costs more model calls and tokens than the selective replay', async () => {
    await injectStaleCache(store, nodes);
    const full = await runtime(createMockModel(), true, 'full').evaluate(SAMPLE_TX);
    await injectStaleCache(store, nodes);
    const selective = await runtime(createMockModel(), true, 'selective').evaluate(SAMPLE_TX);
    expect(selective.errors + full.errors).toBe(0);
    expect(selective.tokens.input).toBeGreaterThan(0);
    expect(selective.llmCalls).toBeLessThan(full.llmCalls);
    expect(selective.tokens.input).toBeLessThan(full.tokens.input);
  });
});
