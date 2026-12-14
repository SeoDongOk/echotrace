import type { StateRecord } from './state-store.js';

/** Where a node's agents read through: a local cache, or a node in another process. */
export interface AgentNode {
  readonly node: string;
  get(key: string): Promise<StateRecord>;
  /** Whether `key` is cached here (a remote node's cache lives in its own process). */
  has?(key: string): boolean;
  /** Pull the current version of these keys from the source of truth. */
  refresh(keys: Iterable<string>): Promise<void>;
  clear(): void;
}

export interface StateSource {
  get(key: string): Promise<StateRecord>;
}

/**
 * The local cache of one agent node. It loads a key from the source of truth on first use and
 * keeps it until refreshed or evicted: a missed invalidation leaves an old version here.
 */
export class NodeCache implements AgentNode {
  private readonly entries = new Map<string, StateRecord>();

  constructor(
    readonly node: string,
    private readonly source: StateSource,
  ) {}

  async get(key: string): Promise<StateRecord> {
    const cached = this.entries.get(key);
    if (cached) return cached;
    const record = await this.source.get(key);
    this.entries.set(key, record);
    return record;
  }

  async refresh(keys: Iterable<string>): Promise<void> {
    for (const key of keys) this.entries.set(key, await this.source.get(key));
  }

  /** Put records the caller already fetched (a remote node cannot reach the source itself). */
  load(records: StateRecord[]): void {
    for (const r of records) this.entries.set(r.key, r);
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  evict(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}
