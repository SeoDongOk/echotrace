import { randomUUID } from 'node:crypto';
import * as Sentry from '@sentry/nestjs';
import type { LanguageModel } from 'ai';
import { DECISION_AGENT, FUNDS_CHECK, POLICY_AGENT, RISK_AGENT } from '../agents/agents.js';
import { type AgentRun, type AgentSpec, NO_TOKENS, type Tokens } from '../agents/types.js';
import type { Transaction } from '../scenario.js';
import type { AgentNode } from './node-cache.js';
import { planReplay } from './replay-planner.js';
import type { CommitResult, DecisionRow, StateStore } from './state-store.js';
import { TrackedState } from './tracked-state.js';

export interface RuntimeOptions {
  /** false = the usual setup: whatever the agents return is final. */
  validate: boolean;
  maxReplays: number;
  /** On a stale read: rerun only the affected agents (EchoTrace), or every agent (baseline). */
  replay?: 'selective' | 'full';
}

export interface EvaluationResult {
  runId: string;
  outcome: DecisionRow['outcome'];
  replays: number;
  staleKeys: string[];
  replayed: string[][];
  llmCalls: number;
  tokens: Tokens;
  /** Agent runs that threw (model errors, bad output). */
  errors: number;
  decision: unknown;
}

export class EchoTraceRuntime {
  constructor(
    private readonly store: StateStore,
    private readonly nodes: Map<string, AgentNode>,
    private readonly model: LanguageModel,
    private readonly agents: AgentSpec[],
    private readonly options: RuntimeOptions,
  ) {}

  evaluate(tx: Transaction): Promise<EvaluationResult> {
    const runId = randomUUID();
    // One conversation per decision, replays included, so Sentry's Conversations view shows every
    // round's model calls together. withScope keeps the id out of the next evaluation.
    return Sentry.withScope((scope) => {
      scope.setConversationId(runId);
      return this.evaluateRun(tx, runId);
    });
  }

  private evaluateRun(tx: Transaction, runId: string): Promise<EvaluationResult> {
    return Sentry.startSpan(
      {
        name: `echotrace.evaluate ${tx.id}`,
        op: 'echotrace.evaluate',
        attributes: { 'transaction.id': tx.id, 'echotrace.validate': this.options.validate },
      },
      async (span) => {
        const runs = new Map<string, AgentRun>();
        const staleKeys: string[] = [];
        const replayed: string[][] = [];
        let toRun = new Set(this.agents.map((a) => a.name));
        let llmCalls = 0;
        const tokens = { ...NO_TOKENS };
        let errors = 0;

        for (let replays = 0; ; replays++) {
          for (const run of await this.runAgents(tx, toRun, runs, replays, runId)) {
            llmCalls += run.llmCalls;
            tokens.input += run.tokens.input;
            tokens.output += run.tokens.output;
            if (run.error !== undefined) errors++;
          }
          const row: DecisionRow = {
            runId,
            transactionId: tx.id,
            outcome: finalOutcome(runs),
            readSet: [...runs.values()].flatMap((r) => r.state.readSet()),
            replays,
            validated: this.options.validate,
          };
          const finish = (outcome: DecisionRow['outcome']): EvaluationResult => {
            span.setAttributes({
              'echotrace.outcome': outcome,
              'echotrace.replays': replays,
              'echotrace.llm_calls': llmCalls,
              'echotrace.stale_keys': staleKeys,
              'echotrace.errors': errors,
            });
            const decision = runs.get(DECISION_AGENT)?.output;
            return { runId, outcome, replays, staleKeys, replayed, llmCalls, tokens, errors, decision };
          };

          if (!this.options.validate) {
            await this.store.recordUnvalidated(row);
            return finish(row.outcome);
          }

          const ungrounded = this.agents
            .filter((a) => {
              const r = runs.get(a.name);
              return r && (r.error !== undefined || r.state.missing(a.required(tx)).length > 0);
            })
            .map((a) => a.name);
          // A run with a missing read or a failed agent cannot commit, but its other reads are still
          // checked, so a stale reader reruns in the same round instead of using up another replay.
          const check: CommitResult = await this.validateAndCommit(row, ungrounded.length === 0);
          if (check.committed) return finish(row.outcome);

          const stale = [...new Set(check.stale.map((s) => s.key))];
          staleKeys.push(...stale.filter((k) => !staleKeys.includes(k)));
          // A deleted key cannot be read again, so no replay can validate this run.
          const deleted = check.stale.some((s) => s.currentVersion === null);
          if (deleted || replays >= this.options.maxReplays) {
            // Could not get a validated run: hand it to a human, and say it was not validated.
            await this.store.recordUnvalidated({ ...row, outcome: 'review', validated: false });
            return finish('review');
          }
          const readSets = new Map([...runs].map(([name, r]) => [name, r.state.readSet()]));
          toRun =
            this.options.replay === 'full'
              ? new Set(this.agents.map((a) => a.name))
              : planReplay(stale, readSets, this.agents, ungrounded);
          replayed.push([...toRun]);
          await this.refreshNodes(toRun, stale);
        }
      },
    );
  }

  /** Runs the named agents in dependency order; returns this round's runs. */
  private async runAgents(tx: Transaction, names: Set<string>, runs: Map<string, AgentRun>, attempt: number, runId: string) {
    const round: AgentRun[] = [];
    for (const spec of this.agents.filter((a) => names.has(a.name))) {
      // ponytail: a failed funds check still runs the LLM agents; finalOutcome rejects anyway.
      // Skip them when LLM cost on rejected transfers matters.
      const run = await Sentry.startSpan(
        {
          name: `echotrace.agent ${spec.name}`,
          op: 'echotrace.agent_run',
          attributes: {
            'gen_ai.agent.name': spec.name,
            'gen_ai.conversation.id': runId,
            'echotrace.attempt': attempt,
            'echotrace.node': spec.node,
          },
        },
        async (span): Promise<AgentRun> => {
          const state = new TrackedState(this.node(spec.node), spec.name);
          try {
            const { output, llmCalls: calls, tokens = NO_TOKENS } = await spec.run({ tx, state, model: this.model, results: runs });
            return { agent: spec.name, output, attempt, state, llmCalls: calls, tokens };
          } catch (error) {
            span.setStatus({ code: 2, message: 'internal_error' });
            span.setAttribute('error.type', error instanceof Error ? error.name : 'unknown');
            Sentry.captureException(error, { tags: { 'gen_ai.agent.name': spec.name } });
            return { agent: spec.name, output: undefined, attempt, state, llmCalls: 0, tokens: NO_TOKENS, error: String(error) };
          }
        },
      );
      runs.set(spec.name, run);
      round.push(run);
    }
    return round;
  }

  /** With `commit` false (the run is not complete), only reports stale reads. */
  private validateAndCommit(row: DecisionRow, commit: boolean): Promise<CommitResult> {
    return Sentry.startSpan(
      {
        name: 'echotrace.validate_commit',
        op: 'echotrace.validate',
        attributes: { 'echotrace.read_set.size': row.readSet.length, 'echotrace.commit_attempted': commit },
      },
      async (span) => {
        const result: CommitResult = commit
          ? await this.store.commitIfFresh(row)
          : { committed: false, stale: await this.store.staleReads(row.readSet) };
        span.setAttribute('echotrace.committed', result.committed);
        if (!result.committed && result.stale.length > 0) {
          const stale = result.stale.map((s) => `${s.key}@v${s.readVersion}->v${s.currentVersion}`);
          span.setAttribute('echotrace.stale', stale);
          span.setStatus({ code: 2, message: 'stale_state' });
          // An Error, not captureMessage: a message event gets a synthetic stack and shows up titled "<anonymous>".
          const error = Object.assign(new Error(`agents read stale state (${stale.join(', ')})`), { name: 'StaleReadError' });
          Sentry.captureException(error, {
            level: 'warning',
            tags: { 'transaction.id': row.transactionId },
            extra: { stale: result.stale, readSet: row.readSet },
            fingerprint: ['echotrace-stale-read', ...result.stale.map((s) => s.key)],
          });
        }
        return result;
      },
    );
  }

  /** Before a replay, pull the stale keys into the caches of the nodes that will rerun. */
  private async refreshNodes(agents: Set<string>, staleKeys: string[]) {
    const nodes = new Set(this.agents.filter((a) => agents.has(a.name)).map((a) => a.node));
    for (const node of nodes) await this.node(node).refresh(staleKeys);
  }

  private node(name: string): AgentNode {
    const cache = this.nodes.get(name);
    if (!cache) throw new Error(`no cache for node ${name}`);
    return cache;
  }
}

export function finalOutcome(runs: Map<string, AgentRun>): DecisionRow['outcome'] {
  const out = <T>(agent: string) => runs.get(agent)?.output as T | undefined;
  if (!out<{ ok: boolean }>(FUNDS_CHECK)?.ok) return 'rejected';
  const decision = out<{ outcome: DecisionRow['outcome'] }>(DECISION_AGENT);
  if (!decision) return 'review';
  // Code holds the model's final call to the analyses it was based on: an approval needs a policy
  // that allows it without review, and low risk. Any other "approved" goes to a human.
  const policy = out<{ allowed: boolean; needsReview: boolean }>(POLICY_AGENT);
  const risk = out<{ riskLevel: string }>(RISK_AGENT);
  const approvable = policy?.allowed === true && !policy.needsReview && risk?.riskLevel === 'low';
  return decision.outcome === 'approved' && !approvable ? 'review' : decision.outcome;
}
