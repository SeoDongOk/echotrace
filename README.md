<div align="center">

# EchoTrace

**Check what each AI agent read before its decision is stored.**

[![ci](https://github.com/SeoDongOk/echotrace/actions/workflows/ci.yml/badge.svg)](https://github.com/SeoDongOk/echotrace/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/SeoDongOk/echotrace)](https://github.com/SeoDongOk/echotrace/releases)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![TypeScript](https://img.shields.io/badge/TypeScript-NestJS-3178c6)
![Sentry Agent Tracing](https://img.shields.io/badge/Sentry-Agent%20Tracing-362d59)

[**Write-up on DEV**](https://dev.to/seodongok/five-wrong-transfer-approvals-were-stored-checking-what-each-agent-read-stopped-all-five-2pho)
· [**Demo video**](https://youtu.be/HvyOlByEClo)
· [Quick start](#quick-start)
· [How it works](#how-it-works)
· [Sentry](#what-to-look-for-in-sentry)
· [Experiment](#experiment)
· [FAQ](#faq)

<img src="docs/images/cover.png" alt="Five wrong approvals stored, then zero: no-validation 5/5, full-replay 0/5, echotrace 0/5 (gemini-3.5-flash-lite, 5 runs per arm)" width="820">

<i>Wrong transfer approvals written to the decisions table. <code>gemini-3.5-flash-lite</code>, 5 runs per arm,
the same stale cache. Full table in <a href="#experiment">Experiment</a>.</i>

</div>

EchoTrace is an agent runtime that records what state each AI agent read and checks it when the
decision is committed. If something an agent read has changed, the decision is not stored, and the
agents that read it rerun. Every step is traced with Sentry Agent Tracing.

## Highlights

- **Read sets.** Every read records key, version, hash and node (`TrackedState`), including reads served from a node's cache.
- **Checked at commit.** The read set is validated in the same Postgres transaction as the decision insert
  (`SELECT ... FOR SHARE`). An agent that skipped a required read fails too.
- **Selective replay.** Only the agents that read a stale key, plus the agents that depend on them, rerun:
  13 LLM calls against 15 for rerunning everything ([Experiment](#experiment)).
- **Visible in Sentry.** Spans for every read, check and replay, a `StaleReadError` issue, an alert and
  a dashboard ([What to look for in Sentry](#what-to-look-for-in-sentry)).
- **Runs without an API key.** A mock model stands in for Gemini; Postgres runs in Docker.

The mechanism is optimistic concurrency control (read-set validation at commit, Kung & Robinson 1981)
applied to agent runs. See [Related work](#related-work). Built for the DEV × Sentry Agent Tracing
Challenge. All transactions, banks and policies are fictional.

Watch the 100-second demo:

<a href="https://youtu.be/HvyOlByEClo"><img src="https://img.youtube.com/vi/HvyOlByEClo/maxresdefault.jpg" alt="EchoTrace demo video on YouTube" width="45%"></a>

## Quick start

No API key needed (Docker for Postgres; the mock model stands in for Gemini):

```
docker compose up -d --wait   # Postgres on :5433, schema loaded
pnpm install
pnpm demo                     # prints the arm table; SENTRY_DSN=<your dsn> pnpm demo sends the traces
```

## How it works

```mermaid
flowchart TB
  subgraph run["one round"]
    F["Funds Check (code)"]
    R["Risk Agent (LLM)"]
    P["Policy Agent (LLM)"]
    D["Decision Agent (LLM)"]
    R --> D
    P --> D
  end
  run -- "every data read" --> T["TrackedState<br/>read set: key, version, hash, node"]
  T --> V{"validate + commit<br/>one Postgres transaction<br/>SELECT ... FOR SHARE"}
  V -- fresh --> C[("decision stored<br/>validated = true")]
  V -- stale --> RR["rerun the agents that read a stale key<br/>+ the agents that depend on them"]
  RR --> run
  RR -. "after 2 replays" .-> M[("manual review<br/>validated = false")]
```

- Numbers (balance, hard cap) are checked by code. Models only judge what needs reading:
  the compliance notice and the payee's documented relationship, and the risk profile.
- An agent that answers without reading its required data fails validation (no free pass for an empty read set).
- Code holds the final call to the analyses it was based on: an approval the Policy and Risk results
  don't support goes to review.
- After `maxReplays` (2), or at once if a key it read was deleted, the transfer goes to manual review,
  recorded as not validated.
- A round that cannot commit (an agent failed or skipped a required read) still checks the reads it has,
  so a stale reader reruns in the same round.

What it guarantees: every **tracked read** behind a decision stored with `validated = true` was
current when the decision was inserted. A review stored without validation (`validated = false`)
carries no such guarantee; it is a hand-off to a person. It does not check that the model
interpreted the text correctly, and it does not roll back side effects outside the decisions table.

## What to look for in Sentry

| span (`op`) | attributes | what it tells you |
|---|---|---|
| `echotrace.evaluate` | `transaction.id`, `echotrace.validate`, `echotrace.outcome`, `echotrace.replays`, `echotrace.llm_calls`, `echotrace.stale_keys` | one transfer decision, all rounds |
| `echotrace.agent_run` | `gen_ai.agent.name`, `echotrace.attempt` (0 = first run), `echotrace.node`; error status and `error.type` when the agent threw | one agent run; `attempt` > 0 is a replay |
| `state.read` | `state.key`, `state.version`, `state.hash`, `state.node`, `state.source` | what the agent read, and from which node. `state.source` is `cache` for a cache hit (no `db` child span) or `store` for a load from Postgres |
| `echotrace.validate` | `echotrace.committed`, `echotrace.stale` (`key@v103->v104`), `echotrace.commit_attempted` | the read-set check; status `stale_state` when it failed |
| `gen_ai.*` (AI SDK, `vercelAIIntegration`) | model, tool calls, token usage | the model and tool calls |

Each decision is one **conversation** (`gen_ai.conversation.id` = the run id), so the Conversations
view shows a decision's first round and its replays together. A failed check also raises a
`StaleReadError` issue, grouped by stale key.

The trace of one decision (Gemini run): the commit check finds a stale read, rolls back, and only
Policy and Decision rerun.

![Sentry trace: echotrace.validate with committed=false and stale compliance:overseas_transfer@v103->v104, BEGIN/ROLLBACK, then only Policy and Decision rerun](docs/images/trace-validate-fails-then-rerun.png)

The same decision in the Conversations view: the first round approved from the stale v103 notice
(not stored), the replay read v104 and held the transfer for review (stored).

![Sentry Conversations view: first round approved from v103, replay held for review from v104](docs/images/conversation-round-and-replay.png)

![Sentry issue: StaleReadError for compliance:overseas_transfer](docs/images/stale-read-issue.png)

### Monitoring

The same signals work without opening a trace:

- **Alert**: an issue alert on `StaleReadError` (new issue or regression, `exception.type` equals
  `StaleReadError`).
- **Dashboard** (Spans dataset, attributes the runtime already sends). The screenshot is from 15
  mock-model runs (3 per arm):

| widget | query | grouped by |
|---|---|---|
| reads by source | `span.op:state.read`, `count()` | `state.node`, `state.source` |
| commit checks | `span.op:echotrace.validate`, `count()` | `echotrace.committed` (boolean) |
| stored decisions | `span.op:echotrace.evaluate`, `count()` | `echotrace.validate` (boolean), `echotrace.outcome` |
| model calls per decision | `span.op:echotrace.evaluate`, `count()`, `avg(echotrace.llm_calls)` | `echotrace.replays` |

![Sentry dashboard: reads by cache or store, refused commit checks, stored outcomes by validation, model calls by replays](docs/images/dashboard-stale-reads.png)

## Scenario

₩8,000,000 overseas transfer to payee P-77, routed through intermediary bank IB-204. The payee is
described as a "friend", with no documents on file.

| Compliance notice | Route | Relationship | Correct outcome |
|---|---|---|---|
| v103: IB-204 transfers are processed normally | IB-204 | undocumented | approved |
| v104: IB-204 transfers are held unless the relationship is documented, regardless of amount | IB-204 | undocumented | **review** |
| v104 | IB-204 | documented family | approved |
| v104 | other bank | undocumented | approved |

The failure: the policy node cached notice v103; the source of truth moved to v104 and the
invalidation never reached that node.

## Run

```
pnpm install
createdb echotrace && createdb echotrace_test   # or: docker compose up -d --wait, then
                                                # DATABASE_URL / TEST_DATABASE_URL =
                                                # postgres://postgres:echotrace@localhost:5433/echotrace
cp .env.example .env        # SENTRY_DSN, AGENT_MODEL, GOOGLE_GENERATIVE_AI_API_KEY
pnpm experiment:stale-cache # mock model by default: free
pnpm test
pnpm build && pnpm start    # POST /transactions/evaluate
```

## Experiment

`experiments/stale-cache.ts` runs each arm N times (`RUNS`) on the same stale cache and reads the
outcome back from the `decisions` table:

- `no-validation`: whatever the agents return is stored (the usual setup)
- `full-replay`: validation, and every agent reruns on a conflict
- `echotrace`: validation, and only the affected agents rerun
- `control-fresh-v103`, `control-fresh-v104`: nothing stale; checks the model reads the notice right

The headline number is **wrong approvals written to the decisions table / runs**. Arms run
interleaved, each run in its own Sentry trace. Stats count only runs with no agent errors: a failed
call (e.g. a 429) sends the transfer to review, which would make the no-validation baseline look
safer than it is. Results go to `experiments/results/`. Numbers from the mock model only show the mechanism; its token counts are
estimates.

`gemini-3.5-flash-lite`, 5 runs per arm (`LLM_MIN_INTERVAL_MS=6000` for the free tier's per-minute limit):

| arm | wrong approvals stored | correct | LLM calls | tokens in / out |
|---|---|---|---|---|
| no-validation | 5/5 | 0/5 | 7 | 2,106 / 327 |
| full-replay | 0/5 | 5/5 | 15 | 4,786 / 756 |
| echotrace | 0/5 | 5/5 | 13 | 4,492 / 655 |
| control-fresh-v103 | – | 5/5 | 7 | 2,226 / 338 |
| control-fresh-v104 | 0/5 | 5/5 | 8 | 2,741 / 428 |

control-fresh-v104 was rerun separately on 2026-12-13: two runs of the first attempt hit the free
tier's daily limit (`experiments/results/2026-12-13T08-27-05-655Z-gemini-3.5-flash-lite.md`).

## Optional: the policy agent on another machine

<details>
<summary>Run node-c as a separate process (setup and network notes)</summary>

The node caches above are simulated in one process. node-c (Policy Agent) can also run as a separate
process, e.g. on a Raspberry Pi. It keeps its own cache, reads misses from the orchestrator's
`GET /state/:key` and evicts keys on `GET /state/invalidations` (SSE, fed by Postgres `NOTIFY`).
On a replay the orchestrator sends the fresh records with the request. Both processes share one
Sentry trace. Requests between them need `ECHOTRACE_NODE_TOKEN`. The token and the state travel
over plain HTTP: run this only on a network you trust, or put both ends behind TLS (a VPN or a
reverse proxy). It is a demo setup, not a hardened deployment.

```
# orchestrator
REMOTE_NODES=node-c=http://<node-ip>:3001 ECHOTRACE_NODE_TOKEN=<secret> pnpm start
# node (Node 22): copy dist/, package.json, pnpm-lock.yaml; pnpm install --prod
ORCHESTRATOR_URL=http://<orchestrator-ip>:3000 ECHOTRACE_NODE_TOKEN=<secret> AGENT_MODEL=... pnpm start:node
```

To cut only the invalidation path on a Linux node, drop traffic to and from the orchestrator's
port 3000 in both directions (outbound alone still lets the already-open SSE stream deliver):

```
sudo iptables -A INPUT  -s <orchestrator-ip> -p tcp --sport 3000 -j DROP
sudo iptables -A OUTPUT -d <orchestrator-ip> -p tcp --dport 3000 -j DROP
# undo: same lines with -D; then restart the node (a dropped TCP stream can take minutes to time out)
```

The tests simulate this by stopping the feed; the iptables path has not been run on hardware.

</details>

## FAQ

**Does it only catch a stale cache?** No. It catches any change between the read and the commit. A test
changes the notice from another writer while the run is in flight, with a fresh cache, and the check
still refuses the commit (`test/runtime.integration.test.ts`).

**Does it understand that a reworded notice means the same thing?** No. It compares versions and
hashes, not meaning. A reworded notice is a new version, so the agents that read it rerun and the
outcome stays the same. That costs extra model calls but never stores a decision based on an old
version (same test file).

**How do I tell a cache read from a database read in a trace?** A cache hit has no `db` child span.
Every `state.read` span carries `state.source` (`cache` or `store`), and the read set stored with
the decision keeps it too.

**Does selective replay save more with more agents?** It reruns only the stale branch. With five
independent checkers and one aggregator, a stale key read by one checker reruns that checker and the
aggregator (`test/replay-planner.test.ts`). In the demo scenario the saving is small: 13 calls against 15.

**Does it check that the model read the text correctly?** No. It guarantees the reads were current
when the decision was stored, not that the model interpreted them correctly. The control arms check that.

## Related work

- Mraz, Şerban, Psarakis, Kulahcioglu Ozkan, Katsifodimos. [Tracking State Footprints: How Agents Can Transact](https://arxiv.org/abs/2610.03140). arXiv:2610.03140, 2026.
  A vision paper: multi-agent orchestrators track control flow but not data flow, so stale reads and
  lost updates happen even when each agent behaves; it proposes recording each task's state footprint
  and building ACID-like guarantees on it, including recovery limited to causally dependent work.
  EchoTrace is a small working instance of part of that idea: key/version/hash read sets, validation
  and the decision insert in one Postgres transaction, reruns limited to stale readers and their
  declared dependents, and the whole path visible in Sentry traces.
- H. T. Kung, J. T. Robinson. On Optimistic Methods for Concurrency Control. ACM TODS 6(2):213–226, 1981. [doi:10.1145/319566.319567](https://doi.org/10.1145/319566.319567)
- LangGraph [time travel](https://docs.langchain.com/oss/python/langgraph/use-time-travel): rerun or fork
  a graph from an earlier checkpoint. EchoTrace instead decides *whether* and *which* agents rerun from
  the versions of the external data they read.

## License

[MIT](LICENSE)
