import type { LanguageModel } from 'ai';
import pg from 'pg';
import { AGENTS } from '../agents/agents.js';
import { type AgentNode, NodeCache } from './node-cache.js';
import { parseRemoteNodes, RemoteNode, remoteAgent } from './remote-node.js';
import { EchoTraceRuntime, type RuntimeOptions } from './runtime.js';
import { StateStore } from './state-store.js';

export const createPool = (url = process.env.DATABASE_URL ?? 'postgres://localhost/echotrace') =>
  new pg.Pool({ connectionString: url });

/**
 * One node per name the agents use. Local nodes are caches over the same source of truth;
 * nodes listed in `remote` (REMOTE_NODES) run in another process.
 */
export function createNodes(
  store: StateStore,
  remote = parseRemoteNodes(process.env.REMOTE_NODES),
  token = process.env.ECHOTRACE_NODE_TOKEN,
): Map<string, AgentNode> {
  if (remote.size > 0 && !token) throw new Error('REMOTE_NODES needs ECHOTRACE_NODE_TOKEN');
  return new Map(
    [...new Set(AGENTS.map((a) => a.node))].map((n) => {
      const url = remote.get(n);
      return [n, url ? new RemoteNode(n, url, token!, store) : new NodeCache(n, store)];
    }),
  );
}

export function createRuntime(store: StateStore, nodes: Map<string, AgentNode>, model: LanguageModel, options: RuntimeOptions) {
  const agents = AGENTS.map((spec) => {
    const node = nodes.get(spec.node);
    return node instanceof RemoteNode ? remoteAgent(spec, node) : spec;
  });
  return new EchoTraceRuntime(store, nodes, model, agents, options);
}
