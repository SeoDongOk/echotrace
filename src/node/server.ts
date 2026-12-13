import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LanguageModel } from 'ai';
import { AGENTS } from '../agents/agents.js';
import { NodeCache } from '../runtime/node-cache.js';
import { TrackedState } from '../runtime/tracked-state.js';
import { RunRequestSchema, StateRecordSchema, TOKEN_HEADER, tokenMatches } from './protocol.js';

const MAX_BODY_BYTES = 1_000_000;
const RECONNECT_MS = 1_000;
const STATE_TIMEOUT_MS = 5_000;

export interface NodeOptions {
  node: string;
  orchestratorUrl: string;
  token: string;
  model: LanguageModel;
  port?: number;
  host?: string;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * An agent node: runs the agents assigned to `node` against its own cache. Cache misses read
 * the orchestrator's state API; the orchestrator's invalidation feed evicts changed keys. If
 * that feed is cut, the cache keeps old versions without noticing (the failure EchoTrace catches).
 */
export async function startNode(opts: NodeOptions) {
  const agents = AGENTS.filter((a) => a.node === opts.node);
  if (agents.length === 0) throw new Error(`no agents run on ${opts.node}`);
  const headers = { [TOKEN_HEADER]: opts.token };

  const cache = new NodeCache(opts.node, {
    async get(key) {
      const res = await fetch(`${opts.orchestratorUrl}/state/${encodeURIComponent(key)}`, {
        headers,
        signal: AbortSignal.timeout(STATE_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`state ${key}: ${res.status}`);
      return StateRecordSchema.parse(await res.json());
    },
  });

  const feed = followInvalidations(opts.orchestratorUrl, headers, cache);

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      send(res, status, { error: String(error instanceof Error ? error.message : error) });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!tokenMatches(req.headers[TOKEN_HEADER], opts.token)) throw new HttpError(401, 'bad token');
    const match = /^\/agents\/([^/]+)\/run$/.exec(req.url ?? '');
    if (req.method !== 'POST' || !match) throw new HttpError(404, 'not found');
    const spec = agents.find((a) => a.name === decodeURIComponent(match[1]));
    if (!spec) throw new HttpError(404, `agent not on ${opts.node}`);
    const parsed = RunRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw new HttpError(400, parsed.error.message);

    cache.load(parsed.data.refresh);
    const state = new TrackedState(cache, spec.name);
    const { output, llmCalls, tokens } = await spec.run({ tx: parsed.data.tx, state, model: opts.model, results: new Map() });
    send(res, 200, { output, llmCalls, tokens, readSet: state.readSet() });
  }

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://localhost:${port}`,
    /** Resolves once the invalidation feed is connected. */
    ready: feed.ready,
    cache,
    /** Test stand-in for a partition: the invalidation feed stops, the server keeps answering. */
    partition: feed.stop,
    close: async () => {
      feed.stop();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** SSE subscription to the orchestrator's state changes; reconnects, and drops the cache on reconnect. */
function followInvalidations(baseUrl: string, headers: Record<string, string>, cache: NodeCache) {
  let stopped = false;
  let abort = new AbortController();
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => (markReady = resolve));

  void (async () => {
    for (let first = true; !stopped; first = false) {
      try {
        abort = new AbortController();
        const res = await fetch(`${baseUrl}/state/invalidations`, { headers, signal: abort.signal });
        if (!res.ok || !res.body) throw new Error(`invalidations: ${res.status}`);
        // Events missed while disconnected are gone: start over from the source of truth.
        if (!first) cache.clear();
        markReady();
        let buffer = '';
        for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
          buffer += chunk;
          const events = buffer.split('\n\n');
          buffer = events.pop() ?? '';
          for (const event of events) {
            const data = event.split('\n').find((l) => l.startsWith('data:'));
            if (data) cache.evict((JSON.parse(data.slice(5)) as { key: string }).key);
          }
        }
      } catch (error) {
        if (!stopped) console.warn(`[echotrace-node] invalidation feed: ${String(error)}`);
      }
      if (!stopped) await new Promise((r) => setTimeout(r, RECONNECT_MS));
    }
  })();

  return {
    ready,
    stop: () => {
      stopped = true;
      abort.abort();
    },
  };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

function send(res: ServerResponse, status: number, body: unknown) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}
