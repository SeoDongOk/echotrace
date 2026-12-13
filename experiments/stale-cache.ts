/**
 * Stale-cache experiment. The policy node holds compliance notice v103 after the source of truth
 * moved to v104 (IB-204 transfers without a documented relationship must be held for review).
 * Same transfer, same model, N runs per arm; the outcome is read back from the decisions table.
 *
 *   pnpm experiment:stale-cache                                  # mock model, 1 run per arm
 *   AGENT_MODEL=gemini-3.5-flash-lite RUNS=5 RUN_DELAY_MS=4000 pnpm experiment:stale-cache
 *   ARMS=no-validation,echotrace pnpm experiment:stale-cache     # a subset
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import * as Sentry from '@sentry/nestjs';
import { createModel } from '../src/agents/model.js';
import { createNodes, createPool, createRuntime } from '../src/runtime/create-runtime.js';
import type { EvaluationResult, RuntimeOptions } from '../src/runtime/runtime.js';
import { StateStore } from '../src/runtime/state-store.js';
import { COMPLIANCE_KEY, COMPLIANCE_V104, injectStaleCache, SAMPLE_TX, seedScenario } from '../src/scenario.js';

type Outcome = EvaluationResult['outcome'];

interface Arm {
  name: string;
  /** Prepares the source of truth and the node caches for one run. */
  setup: 'stale' | 'fresh-v103' | 'fresh-v104';
  options: Omit<RuntimeOptions, 'maxReplays'>;
  expected: Outcome;
}

const ARMS: Arm[] = [
  { name: 'no-validation', setup: 'stale', options: { validate: false }, expected: 'review' },
  { name: 'full-replay', setup: 'stale', options: { validate: true, replay: 'full' }, expected: 'review' },
  { name: 'echotrace', setup: 'stale', options: { validate: true, replay: 'selective' }, expected: 'review' },
  // Controls: does the model read the notice right when nothing is stale?
  { name: 'control-fresh-v103', setup: 'fresh-v103', options: { validate: true }, expected: 'approved' },
  { name: 'control-fresh-v104', setup: 'fresh-v104', options: { validate: true }, expected: 'review' },
];

const RUNS = Number(process.env.RUNS ?? 1);
const RUN_DELAY_MS = Number(process.env.RUN_DELAY_MS ?? 0);
const only = process.env.ARMS?.split(',');
const arms = ARMS.filter((a) => !only || only.includes(a.name));
const modelId = process.env.AGENT_MODEL ?? 'mock';

const pool = createPool();
const store = new StateStore(pool);
const nodes = createNodes(store);
const model = createModel();

async function prepare(setup: Arm['setup']) {
  if (setup === 'stale') return injectStaleCache(store, nodes);
  await seedScenario(store);
  for (const cache of nodes.values()) cache.clear();
  if (setup === 'fresh-v104') await store.put(COMPLIANCE_KEY, COMPLIANCE_V104);
}

interface Run {
  arm: string;
  stored: Outcome | null;
  /** decisions.validated: false when the runtime gave up and handed the transfer to a human. */
  validated: boolean | null;
  correct: boolean;
  staleCaught: boolean;
  replays: number;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  errors: number;
  failed?: string;
}

async function runOnce(arm: Arm): Promise<Run> {
  await prepare(arm.setup);
  const runtime = createRuntime(store, nodes, model, { ...arm.options, maxReplays: 2 });
  const started = performance.now();
  try {
    const r = await runtime.evaluate(SAMPLE_TX);
    const { rows } = await pool.query<{ outcome: Outcome; validated: boolean }>(
      'SELECT outcome, validated FROM decisions WHERE run_id = $1',
      [r.runId],
    );
    const stored = rows[0]?.outcome ?? null; // what was actually committed
    const validated = rows[0]?.validated ?? null;
    return {
      arm: arm.name,
      stored,
      validated,
      // A review the runtime fell back to after giving up is not a correct reading of the notice.
      correct: stored === arm.expected && (!arm.options.validate || validated === true),
      staleCaught: r.staleKeys.includes(COMPLIANCE_KEY),
      replays: r.replays,
      llmCalls: r.llmCalls,
      inputTokens: r.tokens.input,
      outputTokens: r.tokens.output,
      latencyMs: Math.round(performance.now() - started),
      errors: r.errors,
    };
  } catch (error) {
    const latencyMs = Math.round(performance.now() - started);
    return { arm: arm.name, stored: null, validated: null, correct: false, staleCaught: false, replays: 0, llmCalls: 0, inputTokens: 0, outputTokens: 0, latencyMs, errors: 1, failed: String(error) };
  }
}

const mean = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);

/**
 * Headline numbers use clean runs only: a run where an agent call failed (429, bad output) can
 * fall to 'review' by accident, which flatters the no-validation baseline and the review arms.
 * Failed calls also report no tokens, so their cost would be understated.
 */
const isClean = (r: Run) => r.errors === 0 && !r.failed;

function summarize(arm: Arm, all: Run[]) {
  const runs = all.filter(isClean);
  const count = (o: Outcome) => runs.filter((r) => r.stored === o).length;
  return {
    arm: arm.name,
    expected: arm.expected,
    clean: `${runs.length}/${all.length}`,
    correct: `${runs.filter((r) => r.correct).length}/${runs.length}`,
    // The headline number: a wrong approval written to the decisions table.
    wrongApprovals: arm.expected === 'approved' ? '-' : `${count('approved')}/${runs.length}`,
    outcomes: `A${count('approved')} R${count('review')} X${count('rejected')} none${runs.filter((r) => !r.stored).length}`,
    staleCaught: `${runs.filter((r) => r.staleCaught).length}/${runs.length}`,
    replays: mean(runs.map((r) => r.replays)),
    llmCalls: mean(runs.map((r) => r.llmCalls)),
    inTokens: mean(runs.map((r) => r.inputTokens)),
    outTokens: mean(runs.map((r) => r.outputTokens)),
    latencyMs: mean(runs.map((r) => r.latencyMs)),
    handedOff: runs.filter((r) => r.validated === false && r.stored === 'review').length,
    errorsInExcluded: all.reduce((n, r) => n + r.errors, 0),
  };
}

function toMarkdown(rows: ReturnType<typeof summarize>[], runs: Run[]) {
  const cols = Object.keys(rows[0] ?? {});
  const table = [`| ${cols.join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${cols.map((c) => String(r[c as keyof typeof r])).join(' | ')} |`)];
  return [
    `# Stale-cache experiment — ${new Date().toISOString()}`,
    '',
    `model: \`${modelId}\` · runs per arm: ${RUNS} · arms interleaved · stats over clean runs only (no agent errors) · means per run (llmCalls = model steps; tokens as reported by the provider; latency includes LLM_MIN_INTERVAL_MS=${process.env.LLM_MIN_INTERVAL_MS ?? 0} waits)`,
    '',
    ...table,
    '',
    '## Raw runs',
    '',
    '```json',
    ...runs.map((r) => JSON.stringify(r)),
    '```',
    '',
  ].join('\n');
}

try {
  await pool.query(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  const all: Run[] = [];
  // Interleave the arms (round-robin) so a rate-limit spell or a slow minute doesn't land on one arm.
  for (let i = 0; i < RUNS; i++) {
    for (const arm of arms) {
      // One trace per run; otherwise the whole experiment lands in a single trace.
      all.push(await Sentry.startNewTrace(() => runOnce(arm)));
      if (RUN_DELAY_MS) await new Promise((r) => setTimeout(r, RUN_DELAY_MS)); // free-tier rate limits
    }
  }
  const rows = arms.map((arm) => summarize(arm, all.filter((r) => r.arm === arm.name)));
  console.table(rows);
  for (const r of all.filter((x) => x.failed)) console.warn(`[${r.arm}] ${r.failed}`);
  const dir = new URL('./results/', import.meta.url);
  await mkdir(dir, { recursive: true });
  const file = new URL(`${new Date().toISOString().replace(/[:.]/g, '-')}-${modelId.replace(/[^\w.-]/g, '_')}.md`, dir);
  await writeFile(file, toMarkdown(rows, all));
  console.log(`saved ${file.pathname}`);
} finally {
  await Sentry.flush(5000);
  await pool.end();
}
