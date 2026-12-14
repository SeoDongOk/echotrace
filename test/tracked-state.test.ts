import { describe, expect, it } from 'vitest';
import { NodeCache } from '../src/runtime/node-cache.js';
import { hashValue } from '../src/runtime/state-store.js';
import { TrackedState } from '../src/runtime/tracked-state.js';

const cache = {
  node: 'node-c',
  get: async (key: string) => ({ key, version: 103, hash: 'sha256:abc', value: { text: `value of ${key}` } }),
} as unknown as NodeCache;

describe('TrackedState', () => {
  it('records key, version, hash and node for every read', async () => {
    const state = new TrackedState(cache, 'Policy Agent');
    expect(await state.read('compliance:overseas_transfer')).toEqual({ text: 'value of compliance:overseas_transfer' });
    expect(state.readSet()).toMatchObject([{ key: 'compliance:overseas_transfer', version: 103, hash: hashValue({ text: 'value of compliance:overseas_transfer' }), node: 'node-c' }]);
  });

  it('records the hash of the value it returned, not the hash the record claims', async () => {
    // A remote node is sent records with a refresh; a v103 value labelled with v104's hash must not pass as v104.
    const lying = { node: 'node-c', get: async (key: string) => ({ key, version: 104, hash: hashValue({ rule: 'v104' }), value: { rule: 'v103' } }) } as unknown as NodeCache;
    const state = new TrackedState(lying, 'Policy Agent');
    await state.read('compliance:overseas_transfer');
    expect(state.readSet()[0].hash).toBe(hashValue({ rule: 'v103' }));
  });

  it('marks whether each read came from the node cache or from the store', async () => {
    const node = new NodeCache('node-c', { get: async (key) => ({ key, version: 103, hash: 'h', value: { text: 'v103' } }) });
    const state = new TrackedState(node, 'Policy Agent');
    await state.read('compliance:overseas_transfer'); // miss: loaded from the store
    await state.read('compliance:overseas_transfer'); // hit: served from the cache
    expect(state.readSet().map((d) => d.source)).toEqual(['store', 'cache']);
  });

  it('hashes the same value the same regardless of key order (jsonb reorders keys)', () => {
    expect(hashValue({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(hashValue({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 }));
  });

  it('reports required keys that were never read', async () => {
    const state = new TrackedState(cache, 'Policy Agent');
    await state.read('policy:overseas_transfer');
    expect(state.missing(['policy:overseas_transfer', 'compliance:overseas_transfer'])).toEqual(['compliance:overseas_transfer']);
  });

  it('counts an upstream agent result as read', () => {
    const state = new TrackedState(cache, 'Decision Agent');
    state.readUpstream('Risk Agent', { output: { riskLevel: 'low' }, attempt: 0 });
    expect(state.missing(['agent:Risk Agent', 'agent:Policy Agent'])).toEqual(['agent:Policy Agent']);
  });

  it('refuses an upstream result that does not exist', () => {
    const state = new TrackedState(cache, 'Decision Agent');
    expect(() => state.readUpstream('Risk Agent', undefined)).toThrow('no result from Risk Agent');
  });
});
