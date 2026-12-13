import { readFile } from 'node:fs/promises';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DECISION_AGENT, POLICY_AGENT } from '../src/agents/agents.js';
import { createMockModel } from '../src/agents/mock-model.js';
import { TOKEN_HEADER } from '../src/node/protocol.js';
import { startNode } from '../src/node/server.js';
import { createNodes, createPool, createRuntime } from '../src/runtime/create-runtime.js';
import { StateStore } from '../src/runtime/state-store.js';
import { COMPLIANCE_KEY, COMPLIANCE_V104, SAMPLE_TX, seedScenario } from '../src/scenario.js';

const DB = process.env.TEST_DATABASE_URL ?? 'postgres://localhost/echotrace_test';
const TOKEN = 'test-token';
process.env.DATABASE_URL = DB; // the Nest app's store
process.env.ECHOTRACE_NODE_TOKEN = TOKEN;

const pool = createPool(DB);
const store = new StateStore(pool);
let app: INestApplication;
let node: Awaited<ReturnType<typeof startNode>>;
let runtime: ReturnType<typeof createRuntime>;

/** Until the node's cache no longer holds `key` (the invalidation arrived), or give up. */
async function evicted(key: string, timeoutMs = 2_000) {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) {
    if (!node.cache.has(key)) return;
  }
  throw new Error(`${key} still cached on the node`);
}

beforeAll(async () => {
  await pool.query(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  const { AppModule } = await import('../src/app.module.js');
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  node = await startNode({ node: 'node-c', orchestratorUrl: await app.getUrl(), token: TOKEN, model: createMockModel() });
  await node.ready;
  const nodes = createNodes(store, new Map([['node-c', node.url]]), TOKEN);
  runtime = createRuntime(store, nodes, createMockModel(), { validate: true, maxReplays: 2 });
});
beforeEach(async () => {
  await seedScenario(store);
  await evicted(COMPLIANCE_KEY);
});
afterAll(async () => {
  await node?.close();
  await app?.close();
  await pool.end();
});

describe('policy agent on a separate node', () => {
  it('stays correct while the invalidation feed is up', async () => {
    await runtime.evaluate(SAMPLE_TX); // node caches the compliance notice at v103
    expect(node.cache.has(COMPLIANCE_KEY)).toBe(true);
    await store.put(COMPLIANCE_KEY, COMPLIANCE_V104);
    await evicted(COMPLIANCE_KEY);
    const result = await runtime.evaluate(SAMPLE_TX);
    expect(result).toMatchObject({ outcome: 'review', replays: 0, staleKeys: [] });
  });

  it('refuses requests without the node token, on both sides', async () => {
    const run = await fetch(`${node.url}/agents/${encodeURIComponent(POLICY_AGENT)}/run`, {
      method: 'POST',
      body: JSON.stringify({ tx: SAMPLE_TX }),
    });
    expect(run.status).toBe(401);
    const state = await fetch(`${await app.getUrl()}/state/${COMPLIANCE_KEY}`, { headers: { [TOKEN_HEADER]: 'wrong' } });
    expect(state.status).toBe(401);
  });

  // Last: the partition is permanent for this node.
  it('catches the stale policy after the feed is cut, and replays it on the node with fresh data', async () => {
    await runtime.evaluate(SAMPLE_TX);
    node.partition(); // the node keeps answering; only its invalidation feed is gone
    await store.put(COMPLIANCE_KEY, COMPLIANCE_V104);
    await new Promise((r) => setTimeout(r, 200));
    expect(node.cache.has(COMPLIANCE_KEY)).toBe(true); // still v103, nobody told it

    const result = await runtime.evaluate(SAMPLE_TX);
    expect(result.staleKeys).toEqual([COMPLIANCE_KEY]);
    expect(result.replayed).toEqual([[POLICY_AGENT, DECISION_AGENT]]);
    expect(result).toMatchObject({ outcome: 'review', replays: 1 });
  });
});
