import * as Sentry from '@sentry/nestjs';
import type { AgentNode } from './node-cache.js';
import { hashValue, type Dependency } from './state-store.js';

/** A result one agent read from another agent in the same run. */
export interface UpstreamRead {
  agent: string;
  attempt: number;
}

/**
 * Every data read of one agent run goes through here, so the read set comes from our data layer,
 * not from what the model says it read. One instance per agent run.
 */
export class TrackedState {
  private readonly reads: Dependency[] = [];
  private readonly upstream: UpstreamRead[] = [];

  constructor(
    private readonly cache: Pick<AgentNode, 'node' | 'get' | 'has'>,
    private readonly agent: string,
  ) {}

  async read<T = unknown>(key: string): Promise<T> {
    return Sentry.startSpan({ name: `state.read ${key}`, op: 'state.read' }, async (span) => {
      const cached = this.cache.has?.(key);
      const record = await this.cache.get(key);
      const source = cached === undefined ? undefined : cached ? 'cache' : 'store';
      // Hash what the agent actually gets, not the hash the record claims (a remote node is sent records).
      const hash = hashValue(record.value);
      this.reads.push({
        key,
        version: record.version,
        hash,
        node: this.cache.node,
        observedAt: Date.now(),
        source,
      });
      span.setAttributes({
        'state.key': key,
        'state.version': record.version,
        'state.hash': hash,
        'state.node': this.cache.node,
        ...(source && { 'state.source': source }),
        'gen_ai.agent.name': this.agent,
      });
      return record.value as T;
    });
  }

  /** Read another agent's result; recorded so a replay of that agent also replays this one. */
  readUpstream<T>(agent: string, run: { output: T; attempt: number } | undefined): T {
    if (!run) throw new Error(`no result from ${agent} in this run`);
    this.upstream.push({ agent, attempt: run.attempt });
    return run.output;
  }

  /** Reads made on a remote node, reported back with its result. */
  adopt(reads: Dependency[]): void {
    this.reads.push(...reads);
  }

  readSet(): Dependency[] {
    return [...this.reads];
  }

  upstreamReads(): UpstreamRead[] {
    return [...this.upstream];
  }

  /** Required keys (or `agent:<name>` upstream results) this run never read. */
  missing(required: string[]): string[] {
    const read = new Set([...this.reads.map((r) => r.key), ...this.upstream.map((u) => `agent:${u.agent}`)]);
    return required.filter((key) => !read.has(key));
  }
}
