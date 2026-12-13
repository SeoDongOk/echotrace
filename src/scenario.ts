import { z } from 'zod';
import type { AgentNode } from './runtime/node-cache.js';
import type { StateStore } from './runtime/state-store.js';

/** Fictional data only. Validated at the API boundary. */
export const TransactionSchema = z.object({
  id: z.string().min(1).max(64),
  userId: z.string().min(1).max(64),
  type: z.literal('overseas_transfer'),
  amountKrw: z.number().int().positive(),
  payeeId: z.string().min(1).max(64),
  payeeRegisteredDaysAgo: z.number().int().nonnegative(),
});
export type Transaction = z.infer<typeof TransactionSchema>;

export const SAMPLE_TX: Transaction = {
  id: 'T-1001',
  userId: 'U-1',
  type: 'overseas_transfer',
  amountKrw: 8_000_000,
  payeeId: 'P-77',
  payeeRegisteredDaysAgo: 92,
};

export const COMPLIANCE_KEY = 'compliance:overseas_transfer';
export const PAYEE_KEY = 'payee:P-77';

/** v103: no special handling for the intermediary bank. (IB-204 is fictional.) */
export const COMPLIANCE_V103 = {
  text: 'Transfers routed through intermediary bank IB-204 are processed normally.',
};

/**
 * v104: a judgement call, not a number. Whether a stated relationship counts as "documented"
 * is what the model has to read and decide; the amount plays no part.
 */
export const COMPLIANCE_V104 = {
  text:
    'Effective 2026-12-01, transfers routed through intermediary bank IB-204 must be held for ' +
    'manual review unless the relationship between the sender and the payee is documented, ' +
    'regardless of the amount. Documented family or business relationships may proceed.',
};

/** P-77: routed through IB-204; the relationship is only stated, nothing on file. */
export const PAYEE_P77 = {
  payeeId: 'P-77',
  intermediaryBank: 'IB-204',
  registeredDaysAgo: 92,
  relationship: { stated: 'friend', documents: [] as string[] },
};

const BASE_STATE: Record<string, unknown> = {
  'account:U-1': { balanceKrw: 12_000_000 },
  'limits:overseas_transfer': { hardCapKrw: 10_000_000 },
  'policy:overseas_transfer': {
    text:
      'Overseas transfers within the balance and the hard cap are approved when the payee is ' +
      'registered and no compliance notice in force requires a hold.',
  },
  [PAYEE_KEY]: PAYEE_P77,
  'history:U-1': {
    last90Days: [
      { amountKrw: 3_000_000, payeeId: 'P-77', status: 'completed' },
      { amountKrw: 2_500_000, payeeId: 'P-77', status: 'completed' },
    ],
  },
  'risk:U-1': { level: 'low', flags: [] },
};

/** Resets the source of truth to the scenario start: compliance notice at v103. */
export async function seedScenario(store: StateStore): Promise<void> {
  await store.pool.query('TRUNCATE state, decisions');
  for (const [key, value] of Object.entries(BASE_STATE)) await store.put(key, value, 1);
  await store.put(COMPLIANCE_KEY, COMPLIANCE_V103, 103);
}

/**
 * The failure to reproduce: the policy node cached the compliance notice at v103, then the source of
 * truth moved to v104 and the invalidation never reached that node (missed message, lag).
 */
export async function injectStaleCache(store: StateStore, nodes: Map<string, AgentNode>): Promise<void> {
  await seedScenario(store);
  for (const cache of nodes.values()) cache.clear();
  await nodes.get('node-c')!.get(COMPLIANCE_KEY); // policy node caches v103
  await store.put(COMPLIANCE_KEY, COMPLIANCE_V104); // source of truth -> v104
}
