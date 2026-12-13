import type { AgentSpec } from '../agents/types.js';
import { RunResponseSchema, TOKEN_HEADER } from '../node/protocol.js';
import type { Transaction } from '../scenario.js';
import type { AgentNode } from './node-cache.js';
import type { StateRecord, StateStore } from './state-store.js';

const RUN_TIMEOUT_MS = 60_000;

/**
 * An agent node in another process (e.g. a Raspberry Pi). Its agents run there, against its own
 * cache; this side only sends the transaction and gets back the output and what was read.
 */
export class RemoteNode implements AgentNode {
  private pending: StateRecord[] = [];

  constructor(
    readonly node: string,
    readonly url: string,
    private readonly token: string,
    private readonly store: StateStore,
  ) {}

  get(): Promise<StateRecord> {
    throw new Error(`${this.node} is remote: its agents read on the node`);
  }

  /** Queue the current records; they go out with the next run on that node. */
  async refresh(keys: Iterable<string>): Promise<void> {
    this.pending = await Promise.all([...keys].map((k) => this.store.get(k)));
  }

  clear(): void {
    this.pending = [];
  }

  async run(agent: string, tx: Transaction) {
    const refresh = this.pending;
    this.pending = [];
    const res = await fetch(`${this.url}/agents/${encodeURIComponent(agent)}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: this.token },
      body: JSON.stringify({ tx, refresh }),
      signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`${this.node} answered ${res.status}: ${await res.text()}`);
    // ponytail: the node's reported read set is trusted (our own node, token-protected).
    return RunResponseSchema.parse(await res.json());
  }
}

/** The same agent, run on the remote node; its reads land in this run's read set. */
export function remoteAgent(spec: AgentSpec, node: RemoteNode): AgentSpec {
  if (spec.dependsOn.length > 0) throw new Error(`${spec.name} reads other agents' results; it cannot run remotely`);
  return {
    ...spec,
    async run(ctx) {
      const result = await node.run(spec.name, ctx.tx);
      ctx.state.adopt(result.readSet);
      return { output: result.output, llmCalls: result.llmCalls, tokens: result.tokens };
    },
  };
}

/** `node-c=http://pi.local:3001,node-a=http://...` */
export function parseRemoteNodes(value = ''): Map<string, string> {
  return new Map(
    value
      .split(',')
      .filter(Boolean)
      .map((pair) => {
        const [node, url] = pair.split('=');
        if (!node || !url) throw new Error(`bad REMOTE_NODES entry: ${pair}`);
        return [node.trim(), url.trim().replace(/\/$/, '')];
      }),
  );
}
