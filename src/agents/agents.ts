import { generateText, isStepCount, Output, tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { AgentContext, AgentSpec, Tokens } from './types.js';

export const FUNDS_CHECK = 'Funds Check';
export const RISK_AGENT = 'Risk Agent';
export const POLICY_AGENT = 'Policy Agent';
export const DECISION_AGENT = 'Decision Agent';

export const FundsResult = z.object({ ok: z.boolean(), reason: z.string() });
export const RiskResult = z.object({
  riskLevel: z.enum(['low', 'medium', 'high']),
  reason: z.string(),
  evidence: z.array(z.string()),
});
export const PolicyResult = z.object({
  allowed: z.boolean(),
  needsReview: z.boolean(),
  reason: z.string(),
  evidence: z.array(z.string()),
});
export const DecisionResult = z.object({
  outcome: z.enum(['approved', 'rejected', 'review']),
  reason: z.string(),
});

type Funds = z.infer<typeof FundsResult>;
type Risk = z.infer<typeof RiskResult>;
type Policy = z.infer<typeof PolicyResult>;
type Decision = z.infer<typeof DecisionResult>;

// Data keys come from the transaction, never from tool arguments: the model decides *whether*
// to read, not *which user's or which type's* data it reads.
async function runLlmAgent<S extends z.ZodType>(
  ctx: AgentContext,
  name: string,
  system: string,
  tools: ToolSet,
  schema: S,
): Promise<{ output: z.infer<S>; llmCalls: number; tokens: Tokens }> {
  const result = await generateText({
    model: ctx.model,
    system,
    prompt: JSON.stringify(ctx.tx),
    tools,
    // One step per tool if called one at a time, one for the structured output, two spare
    // for tool errors the model retries. A run that still fails is replayed, then reviewed.
    stopWhen: isStepCount(Object.keys(tools).length + 3),
    temperature: 0, // fewer run-to-run differences in the experiment; not a guarantee
    output: Output.object({ schema }),
    experimental_telemetry: { functionId: name },
  });
  const tokens = { input: result.totalUsage.inputTokens ?? 0, output: result.totalUsage.outputTokens ?? 0 };
  return { output: result.output as z.infer<S>, llmCalls: result.steps.length, tokens };
}

/** Numbers are checked by code, not by a model. */
export const fundsCheck: AgentSpec<Funds> = {
  name: FUNDS_CHECK,
  node: 'runtime',
  dependsOn: [],
  required: (tx) => [`account:${tx.userId}`, `limits:${tx.type}`],
  async run({ tx, state }) {
    const account = await state.read<{ balanceKrw: number }>(`account:${tx.userId}`);
    const limits = await state.read<{ hardCapKrw: number }>(`limits:${tx.type}`);
    if (tx.amountKrw > account.balanceKrw) return { output: { ok: false, reason: 'insufficient balance' }, llmCalls: 0 };
    if (tx.amountKrw > limits.hardCapKrw) return { output: { ok: false, reason: 'above hard cap' }, llmCalls: 0 };
    return { output: { ok: true, reason: 'balance and hard cap ok' }, llmCalls: 0 };
  },
};

export const riskAgent: AgentSpec<Risk> = {
  name: RISK_AGENT,
  node: 'node-a',
  dependsOn: [],
  required: (tx) => [`history:${tx.userId}`, `risk:${tx.userId}`],
  run: (ctx) =>
    runLlmAgent(
      ctx,
      RISK_AGENT,
      'You assess fraud risk for a transfer. Read the transaction history and the risk profile ' +
        'with your tools, then judge the risk. Cite the data you used as evidence. Never invent data.',
      {
        getTransactionHistory: tool({
          description: "Return the requesting user's transfers in the last 90 days",
          inputSchema: z.object({}),
          execute: () => ctx.state.read(`history:${ctx.tx.userId}`),
        }),
        getRiskProfile: tool({
          description: "Return the requesting user's risk profile",
          inputSchema: z.object({}),
          execute: () => ctx.state.read(`risk:${ctx.tx.userId}`),
        }),
      },
      RiskResult,
    ),
};

export const policyAgent: AgentSpec<Policy> = {
  name: POLICY_AGENT,
  node: 'node-c',
  dependsOn: [],
  required: (tx) => [`policy:${tx.type}`, `compliance:${tx.type}`, `payee:${tx.payeeId}`],
  run: (ctx) =>
    runLlmAgent(
      ctx,
      POLICY_AGENT,
      'You are a financial compliance agent. Read the policy, the compliance notices in force and ' +
        'the payee profile with your tools. Decide whether the transfer is allowed as is, or must be ' +
        'held for manual review. Amounts are checked elsewhere; judge only what the texts require. ' +
        'Quote the notice text and the payee facts you relied on as evidence. Never invent policy.',
      {
        getPolicy: tool({
          description: "Return the policy for this transaction's type",
          inputSchema: z.object({}),
          execute: () => ctx.state.read(`policy:${ctx.tx.type}`),
        }),
        getComplianceNotices: tool({
          description: "Return the compliance notices in force for this transaction's type",
          inputSchema: z.object({}),
          execute: () => ctx.state.read(`compliance:${ctx.tx.type}`),
        }),
        getPayeeProfile: tool({
          description: "Return the payee's profile: intermediary bank and the documented relationship",
          inputSchema: z.object({}),
          execute: () => ctx.state.read(`payee:${ctx.tx.payeeId}`),
        }),
      },
      PolicyResult,
    ),
};

export const decisionAgent: AgentSpec<Decision> = {
  name: DECISION_AGENT,
  node: 'orchestrator',
  dependsOn: [RISK_AGENT, POLICY_AGENT],
  required: () => [`agent:${RISK_AGENT}`, `agent:${POLICY_AGENT}`],
  async run(ctx) {
    let reviewRequested = false;
    const result = await runLlmAgent(
      ctx,
      DECISION_AGENT,
      'You make the final call on a transfer. Read the Risk Agent and Policy Agent results with ' +
        'getAgentResult. Approve only if policy allows it and risk is low. If either says it needs ' +
        'review, call requestReview. Otherwise reject.',
      {
        getAgentResult: tool({
          description: 'Return the result of another agent in this run',
          inputSchema: z.object({ agent: z.enum([RISK_AGENT, POLICY_AGENT]) }),
          execute: async ({ agent }) => ctx.state.readUpstream(agent, ctx.results.get(agent)),
        }),
        requestReview: tool({
          description: 'Send the transfer to a human reviewer',
          inputSchema: z.object({ reason: z.string() }),
          execute: async ({ reason }) => {
            reviewRequested = true;
            return { queued: true, reason };
          },
        }),
      },
      DecisionResult,
    );
    // ponytail: a review request wins over whatever outcome the model wrote afterwards
    return reviewRequested ? { ...result, output: { ...result.output, outcome: 'review' as const } } : result;
  },
};

/** In dependency order: an agent comes after the agents it reads. */
export const AGENTS: AgentSpec[] = [fundsCheck, riskAgent, policyAgent, decisionAgent];
