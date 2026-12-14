import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { TransactionSchema } from '../scenario.js';

/** Shared secret on every request between the orchestrator and agent nodes. */
export const TOKEN_HEADER = 'x-echotrace-token';

export function tokenMatches(given: unknown, expected = process.env.ECHOTRACE_NODE_TOKEN): boolean {
  if (!expected || typeof given !== 'string') return false; // no token configured = closed
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const StateRecordSchema = z.object({
  key: z.string(),
  version: z.number().int(),
  hash: z.string(),
  value: z.unknown(),
});

export const DependencySchema = z.object({
  key: z.string(),
  version: z.number().int(),
  hash: z.string(),
  node: z.string(),
  observedAt: z.number(),
  source: z.enum(['cache', 'store']).optional(),
});

/** POST /agents/:name/run */
export const RunRequestSchema = z.object({
  tx: TransactionSchema,
  /** Fresh records for a replay: the node may not reach the source of truth itself. */
  refresh: z.array(StateRecordSchema).default([]),
});

export const RunResponseSchema = z.object({
  output: z.unknown(),
  llmCalls: z.number().int().nonnegative(),
  tokens: z.object({ input: z.number(), output: z.number() }).default({ input: 0, output: 0 }),
  readSet: z.array(DependencySchema),
});
