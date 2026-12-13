import { describe, expect, it } from 'vitest';
import { DECISION_AGENT, FUNDS_CHECK, POLICY_AGENT, RISK_AGENT } from '../src/agents/agents.js';
import type { AgentRun } from '../src/agents/types.js';
import { finalOutcome } from '../src/runtime/runtime.js';

const runs = (outputs: Record<string, unknown>) =>
  new Map(Object.entries(outputs).map(([agent, output]) => [agent, { agent, output } as AgentRun]));
const ok = {
  [FUNDS_CHECK]: { ok: true },
  [RISK_AGENT]: { riskLevel: 'low' },
  [POLICY_AGENT]: { allowed: true, needsReview: false },
  [DECISION_AGENT]: { outcome: 'approved' },
};

describe('finalOutcome', () => {
  it('keeps an approval that policy and risk support', () => {
    expect(finalOutcome(runs(ok))).toBe('approved');
  });

  it('sends an approval to review when policy said it needs review', () => {
    expect(finalOutcome(runs({ ...ok, [POLICY_AGENT]: { allowed: true, needsReview: true } }))).toBe('review');
  });

  it('sends an approval to review when risk is not low', () => {
    expect(finalOutcome(runs({ ...ok, [RISK_AGENT]: { riskLevel: 'high' } }))).toBe('review');
  });

  it('rejects when the funds check fails, whatever the model said', () => {
    expect(finalOutcome(runs({ ...ok, [FUNDS_CHECK]: { ok: false } }))).toBe('rejected');
  });

  it('goes to review when the decision agent produced nothing', () => {
    expect(finalOutcome(runs({ ...ok, [DECISION_AGENT]: undefined }))).toBe('review');
  });
});
