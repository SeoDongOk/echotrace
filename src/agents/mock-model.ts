import { MockLanguageModelV4 } from 'ai/test';
import type { Transaction } from '../scenario.js';

/**
 * A deterministic stand-in for an LLM, for development and tests. Like a real model it only
 * knows what its tools return: it calls each agent's tools, then answers from the results.
 * Fed stale data, it makes the same wrong call a real model would.
 */
type Prompt = Array<{ role: string; content: unknown }>;
type Part = { type?: string; text?: string; toolName?: string; output?: { value?: unknown } };

const usage = (input: number, output: number) => ({
  inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: output, text: output, reasoning: undefined },
});

const parts = (prompt: Prompt): Part[] =>
  prompt.flatMap((m) => (Array.isArray(m.content) ? (m.content as Part[]) : []));

function transactionFrom(prompt: Prompt): Transaction {
  const user = prompt.find((m) => m.role === 'user');
  const text = Array.isArray(user?.content) ? (user.content as Part[]).find((p) => p.type === 'text')?.text : undefined;
  return JSON.parse(text ?? '{}') as Transaction;
}

function toolResults(prompt: Prompt): Array<{ toolName: string; value: any }> {
  return parts(prompt)
    .filter((p) => p.type === 'tool-result')
    .map((p) => ({ toolName: p.toolName ?? '', value: p.output?.value ?? p.output }));
}

let callSeq = 0;
const toolCall = (toolName: string, input: unknown) => ({
  type: 'tool-call' as const,
  toolCallId: `mock-${++callSeq}`,
  toolName,
  input: JSON.stringify(input),
});

function plan(tools: Set<string>, tx: Transaction, results: Array<{ toolName: string; value: any }>) {
  const got = (name: string) => results.find((r) => r.toolName === name)?.value;

  if (tools.has('getComplianceNotices')) {
    if (results.length === 0) return [toolCall('getPolicy', {}), toolCall('getComplianceNotices', {}), toolCall('getPayeeProfile', {})];
    // ponytail: a keyword reading of the notice, standing in for the model's judgement.
    const notice = String(got('getComplianceNotices')?.text ?? '');
    const payee = got('getPayeeProfile') ?? {};
    const route = String(payee.intermediaryBank ?? '');
    const holdsRoute = /held for manual review/i.test(notice) && route !== '' && notice.includes(route);
    const documented = (payee.relationship?.documents ?? []).length > 0;
    if (holdsRoute && !documented) {
      return answer({ allowed: false, needsReview: true, reason: `routed via ${route} and the relationship is not documented`, evidence: [notice] });
    }
    return answer({ allowed: true, needsReview: false, reason: holdsRoute ? 'relationship documented' : 'no notice requires a hold', evidence: [notice] });
  }

  if (tools.has('getRiskProfile')) {
    if (results.length === 0) return [toolCall('getTransactionHistory', {}), toolCall('getRiskProfile', {})];
    const level = got('getRiskProfile')?.level ?? 'medium';
    return answer({ riskLevel: level, reason: `risk profile is ${level}`, evidence: [JSON.stringify(got('getRiskProfile'))] });
  }

  if (tools.has('getAgentResult')) {
    const upstream = results.filter((r) => r.toolName === 'getAgentResult').map((r) => r.value);
    if (upstream.length === 0) return [toolCall('getAgentResult', { agent: 'Risk Agent' }), toolCall('getAgentResult', { agent: 'Policy Agent' })];
    const policy = upstream.find((v) => v && 'allowed' in v);
    const risk = upstream.find((v) => v && 'riskLevel' in v);
    const reviewed = results.some((r) => r.toolName === 'requestReview');
    if (policy?.needsReview && !reviewed) return [toolCall('requestReview', { reason: policy.reason })];
    if (policy?.needsReview) return answer({ outcome: 'review', reason: policy.reason });
    if (policy?.allowed && risk?.riskLevel === 'low') return answer({ outcome: 'approved', reason: `${policy.reason}; risk low` });
    return answer({ outcome: 'rejected', reason: 'policy or risk does not allow it' });
  }

  throw new Error(`mock model has no script for tools: ${[...tools].join(', ')}`);
}

const answer = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }];

export function createMockModel(): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-reasoner',
    doGenerate: async (options) => {
      const prompt = options.prompt as Prompt;
      const tools = new Set((options.tools ?? []).map((t) => t.name));
      const content = plan(tools, transactionFrom(prompt), toolResults(prompt));
      const isToolStep = content[0]?.type === 'tool-call';
      return {
        content,
        finishReason: { unified: isToolStep ? ('tool-calls' as const) : ('stop' as const), raw: undefined },
        usage: usage(Math.ceil(JSON.stringify(prompt).length / 4), Math.ceil(JSON.stringify(content).length / 4)),
        warnings: [],
      };
    },
  });
}
