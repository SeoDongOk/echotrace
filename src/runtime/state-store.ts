import { createHash } from 'node:crypto';
import pg from 'pg';

export interface StateRecord {
  key: string;
  version: number;
  hash: string;
  value: unknown;
}

/** One read an agent made: which key, at which version, through which node. */
export interface Dependency {
  key: string;
  version: number;
  hash: string;
  node: string;
  observedAt: number;
  /** Served from the node's cache, or loaded from the store on a miss. */
  source?: 'cache' | 'store';
}

export interface StaleKey {
  key: string;
  readVersion: number;
  currentVersion: number | null;
}

export interface DecisionRow {
  runId: string;
  transactionId: string;
  outcome: 'approved' | 'rejected' | 'review';
  readSet: Dependency[];
  replays: number;
  validated: boolean;
}

export type CommitResult = { committed: true } | { committed: false; stale: StaleKey[] };

/** Object keys sorted, so a value read back from jsonb (which reorders keys) hashes the same. */
const sortKeys = (_key: string, v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v;

export const hashValue = (value: unknown): string =>
  `sha256:${createHash('sha256').update(JSON.stringify(value, sortKeys)).digest('hex')}`;

/** The authoritative state (source of truth) in Postgres. */
export class StateStore {
  constructor(readonly pool: pg.Pool) {}

  async get(key: string): Promise<StateRecord> {
    const { rows } = await this.pool.query<StateRecord>(
      'SELECT key, version, hash, value FROM state WHERE key = $1',
      [key],
    );
    if (rows.length === 0) throw new Error(`no state for key ${key}`);
    return rows[0];
  }

  /** Writes a new value and bumps the version (or sets an explicit one, for seeding). */
  async put(key: string, value: unknown, version?: number): Promise<StateRecord> {
    const { rows } = await this.pool.query<StateRecord>(
      `INSERT INTO state (key, version, hash, value) VALUES ($1, COALESCE($4, 1), $2, $3)
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value, hash = EXCLUDED.hash, updated_at = now(),
             version = COALESCE($4, state.version + 1)
       RETURNING key, version, hash, value`,
      [key, hashValue(value), JSON.stringify(value), version ?? null],
    );
    // Invalidation feed for node caches in other processes; delivered by Postgres on commit.
    await this.pool.query("SELECT pg_notify('state_changed', $1)", [key]);
    return rows[0];
  }

  /**
   * Validate and commit in one transaction. The read set's rows are locked FOR SHARE, so a
   * writer cannot change them between the version check and the decision insert.
   * `onLocked` is a test seam: it runs while the locks are held.
   */
  async commitIfFresh(row: DecisionRow, onLocked?: () => Promise<void>): Promise<CommitResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ key: string; version: number; hash: string }>(
        'SELECT key, version, hash FROM state WHERE key = ANY($1) ORDER BY key FOR SHARE',
        [[...new Set(row.readSet.map((d) => d.key))]],
      );
      const stale = findStale(row.readSet, rows);
      if (stale.length > 0) {
        await client.query('ROLLBACK');
        return { committed: false, stale };
      }
      await onLocked?.();
      await insertDecision(client, row);
      await client.query('COMMIT');
      return { committed: true };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** The stale reads in a read set, without committing anything (a run that cannot commit yet). */
  async staleReads(readSet: Dependency[]): Promise<StaleKey[]> {
    const { rows } = await this.pool.query<{ key: string; version: number; hash: string }>(
      'SELECT key, version, hash FROM state WHERE key = ANY($1)',
      [[...new Set(readSet.map((d) => d.key))]],
    );
    return findStale(readSet, rows);
  }

  /** Records a decision without validation: the baseline (no EchoTrace) and hand-offs to review. */
  async recordUnvalidated(row: DecisionRow): Promise<void> {
    await insertDecision(this.pool, row);
  }
}

/**
 * Every read is checked, not one per key: two agents may have read the same key through different
 * caches at different versions. Hash too, in case a version number was reused. A deleted key is
 * stale with currentVersion null.
 */
function findStale(readSet: Dependency[], rows: { key: string; version: number; hash: string }[]): StaleKey[] {
  const current = new Map(rows.map((r) => [r.key, r]));
  const stale = new Map<string, StaleKey>();
  for (const d of readSet) {
    const now = current.get(d.key);
    if (now?.version === d.version && now.hash === d.hash) continue;
    stale.set(`${d.key}@${d.version}`, { key: d.key, readVersion: d.version, currentVersion: now?.version ?? null });
  }
  return [...stale.values()];
}

function insertDecision(db: pg.Pool | pg.PoolClient, row: DecisionRow) {
  return db.query(
    `INSERT INTO decisions (run_id, transaction_id, outcome, read_set, replays, validated)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [row.runId, row.transactionId, row.outcome, JSON.stringify(row.readSet), row.replays, row.validated],
  );
}
