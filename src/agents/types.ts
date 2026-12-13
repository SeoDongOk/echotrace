import type { LanguageModel } from 'ai';
import type { TrackedState } from '../runtime/tracked-state.js';
import type { Transaction } from '../scenario.js';

export interface AgentRun<O = unknown> {
  agent: string;
  output: O;
  attempt: number;
  state: TrackedState;
  llmCalls: number;
  tokens: Tokens;
  /** Set when the run threw (model error, step budget, bad output); the run is replayed. */
  error?: string;
}

export interface Tokens {
  input: number;
  output: number;
}

export const NO_TOKENS: Tokens = { input: 0, output: 0 };

export interface AgentContext {
  tx: Transaction;
  state: TrackedState;
  model: LanguageModel;
  results: Map<string, AgentRun>;
}

export interface AgentSpec<O = unknown> {
  name: string;
  /** Which node's local cache this agent reads through. */
  node: string;
  /** Agents whose results this one reads; a replay of them replays this one too. */
  dependsOn: string[];
  /** Keys (or `agent:<name>`) the run must have read, or its result is not grounded. */
  required(tx: Transaction): string[];
  run(ctx: AgentContext): Promise<{ output: O; llmCalls: number; tokens?: Tokens }>;
}
