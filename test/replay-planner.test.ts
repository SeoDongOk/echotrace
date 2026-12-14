import { describe, expect, it } from 'vitest';
import { AGENTS, DECISION_AGENT, FUNDS_CHECK, POLICY_AGENT, RISK_AGENT } from '../src/agents/agents.js';
import { planReplay } from '../src/runtime/replay-planner.js';
import type { Dependency } from '../src/runtime/state-store.js';

const dep = (key: string): Dependency => ({ key, version: 1, hash: 'h', node: 'n', observedAt: 0 });

const readSets = new Map<string, Dependency[]>([
  [FUNDS_CHECK, [dep('account:U-1'), dep('limits:overseas_transfer')]],
  [RISK_AGENT, [dep('history:U-1'), dep('risk:U-1')]],
  [POLICY_AGENT, [dep('policy:overseas_transfer'), dep('compliance:overseas_transfer')]],
  [DECISION_AGENT, []],
]);

describe('planReplay', () => {
  it('reruns the agent that read the stale key and the agents that read its result', () => {
    expect(planReplay(['compliance:overseas_transfer'], readSets, AGENTS)).toEqual(new Set([POLICY_AGENT, DECISION_AGENT]));
  });

  it('leaves agents with fresh reads alone', () => {
    expect(planReplay(['risk:U-1'], readSets, AGENTS)).toEqual(new Set([RISK_AGENT, DECISION_AGENT]));
  });

  it('reruns an ungrounded agent even when no key is stale', () => {
    expect(planReplay([], readSets, AGENTS, [RISK_AGENT])).toEqual(new Set([RISK_AGENT, DECISION_AGENT]));
  });

  it('reruns only the stale branch and the aggregator in a wider graph of independent checkers', () => {
    // Hypothetical graph, not the demo scenario: five checkers that each read their own key, one aggregator.
    const checkers = ['A', 'B', 'C', 'D', 'E'];
    const spec = (name: string, dependsOn: string[]) => ({ name, dependsOn }) as unknown as (typeof AGENTS)[number];
    const agents = [...checkers.map((c) => spec(c, [])), spec('Aggregator', checkers)];
    const reads = new Map(checkers.map((c) => [c, [dep(`key:${c}`)]]));
    expect(planReplay(['key:C'], reads, agents)).toEqual(new Set(['C', 'Aggregator']));
  });

  it('reruns nothing when nothing is stale', () => {
    expect(planReplay([], readSets, AGENTS).size).toBe(0);
  });
});
