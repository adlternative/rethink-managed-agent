# rethink-managed-agent: a thin harness + a pluggable sandbox

## 0. In one line

**The harness does exactly one thing: run the agent loop and write everything to an append-only event log.**
The sandbox is a pluggable "compute lease", not part of the session; a session only holds a "workspace
reference" and rents a sandbox when it actually needs to execute.

## 1. Why the existing products feel "heavy"

Taking Claude Managed Agents / Qoder Cloud Agent as the reference, the weight comes not from feature
count but from a few couplings:

| Coupling | Consequence |
|---|---|
| session ≡ container lifecycle | suspending a session means snapshotting/freezing the whole container; resuming waits for it to boot; one session can only run in one container |
| the tool stack is baked into the platform | adding a tool means changing the platform; users can't bring their own shell or their own MCP |
| state scattered across the platform DB + container disk | "resume" has to restore both, with fuzzy semantics; you can't move a session to a different sandbox |
| the control plane owns orchestration | plan mode, sub-agents, approval flows all live in the platform layer, so every new capability thickens the platform |

pi (Mario Zechner's pi coding agent) takes the opposite approach: a tiny loop, tools that are plain
functions, a session that is a replayable JSONL tree, and every "advanced capability" as an extension
rather than core. This design ports that philosophy to a "managed/cloud" shape and adds the one layer
pi doesn't have: decoupling the sandbox.

## 2. Design principles

1. **A very thin harness**: core is only the loop, the event log, tool dispatch, and the provider
   abstraction. Target < 1500 lines.
2. **Everything is an event**: session state = the fold of the event log. There is no second source of truth.
3. **The sandbox is a lease, not a possession**: a session doesn't own a sandbox; it acquires one when
   needed and releases it when done.
4. **The workspace is what's persistent**: file state is expressed as a git commit + diff or a volume
   snapshot; the sandbox is just ephemeral compute that loads it.
5. **Tools are provider-agnostic**: a tool only gets the `ctx.sandbox` interface and doesn't know whether
   it's backed by the local host, docker, or firecracker.
6. **Extensions are modules**: tools, system-prompt fragments, event hooks, and sandbox providers are all
   plain importable modules — no plugin registry.

## 3. The three layers

```
┌──────────────────────────────────────────────────────────┐
│ Control Plane (optional, very thin)                       │
│ HTTP/WS: createSession / send / stream / list             │
└───────────────┬──────────────────────────────────────────┘
                │
┌───────────────▼──────────────────────────────────────────┐
│ Harness Core                                              │
│  AgentLoop  ─ Model provider ─ ToolRegistry ─ EventLog     │
│      │                                                    │
│      │ ctx.sandbox (interface)                            │
└──────┼───────────────────────────────────────────────────┘
       │ SandboxLease (acquire / release)
┌──────▼───────────────────────────────────────────────────┐
│ Sandbox Layer (pluggable)                                 │
│  Provider: local | docker | firecracker | e2b | k8s | ssh  │
│  WorkspaceMaterializer: git | volume-snapshot | rsync      │
└──────────────────────────────────────────────────────────┘
```

Three independent lifecycles:

| Object | Lifecycle | Persisted as |
|---|---|---|
| Session | the lifetime of the conversation, can be suspended for days | event log (JSONL) |
| Workspace | code/file state, shareable across sessions | git ref + diff, or snapshot id |
| Sandbox | minutes to hours, disposable at any time | nothing (throwaway) |

## 4. Core interfaces

### 4.1 Sandbox (the minimal surface a provider must implement)

```ts
interface Sandbox {
  id: string;
  exec(cmd: string, opts?: { cwd?: string; env?: Record<string,string>; timeoutMs?: number; signal?: AbortSignal })
    : AsyncIterable<ExecChunk>;              // streamed stdout/stderr + exit
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  // optional capabilities, declared so tools can degrade gracefully
  capabilities: { ports?: boolean; snapshot?: boolean; gpu?: boolean };
  exposePort?(port: number): Promise<URL>;
  snapshot?(): Promise<SnapshotRef>;
}

interface SandboxProvider {
  name: string;
  acquire(req: SandboxRequest): Promise<SandboxLease>;
}

interface SandboxRequest {
  workspace: WorkspaceRef;      // what to load inside
  image?: string;
  resources?: { cpu?: number; memMb?: number };
  secrets?: Record<string,string>;   // injected at lease time, never logged
  affinity?: string;            // hint the provider to reuse an existing sandbox (many sessions, one workspace)
}

interface SandboxLease {
  sandbox: Sandbox;
  release(): Promise<void>;     // return it; the provider decides whether to destroy or pool
  ttlMs: number;                // auto-reclaim after this much idle time
}
```

`exec/readFile/writeFile` are enough to run 90% of tools. Everything else goes behind capabilities.

### 4.2 Workspace (the persistent layer, the bridge between session and sandbox)

```ts
type WorkspaceRef =
  | { kind: "git"; remote: string; base: string; patch?: BlobRef }   // commit + uncommitted diff
  | { kind: "snapshot"; provider: string; id: string }               // volume / overlay snapshot
  | { kind: "local"; path: string };                                 // local dev

interface WorkspaceMaterializer {
  materialize(ref: WorkspaceRef, sb: Sandbox): Promise<void>;  // put the workspace into the sandbox
  capture(sb: Sandbox, prev: WorkspaceRef): Promise<WorkspaceRef>; // extract new state from the sandbox
}
```

On suspend: `capture` → a new `WorkspaceRef` is written to the event log → `lease.release()`.
On resume: read the log to get the latest `WorkspaceRef` → `acquire` → `materialize`. The sandbox can be
brand new, or even a different provider.

### 4.3 Session and the event log

```ts
type Event =
  | { t: "user"; text: string }
  | { t: "assistant"; content: ContentBlock[] }
  | { t: "tool_call"; id: string; name: string; input: unknown }
  | { t: "tool_result"; id: string; output: unknown; truncated?: boolean }
  | { t: "workspace"; ref: WorkspaceRef }          // a workspace-state change point
  | { t: "sandbox"; action: "acquired" | "released"; provider: string; sandboxId: string }
  | { t: "meta"; ... };                             // model switch, system-prompt fragments, etc.

interface Session {
  id: string;
  log: EventLog;                    // append(ev) / replay() / fork(atEventId)
  workspace(): WorkspaceRef;        // the latest ref, from folding the log
}
```

The key: **a session has no sandbox field**. The sandbox only appears as events, for audit and debugging.
Like pi, the log is a tree: `fork(atEventId)` yields a branch session sharing the prefix. Two branches can
each rent their own sandbox, or share one via `affinity`.

### 4.4 The agent loop (the heart of the harness, sketched)

```ts
async function run(session: Session, model: Model, tools: ToolRegistry, provider: SandboxProvider) {
  let lease: SandboxLease | null = null;
  const sandbox = async () => (lease ??= await acquireAndLog(session, provider)).sandbox;

  while (true) {
    const msgs = session.log.replay();                 // folded into model context
    const resp = await model.stream(msgs, tools.schemas());
    session.log.append({ t: "assistant", content: resp.content });
    const calls = resp.toolCalls();
    if (calls.length === 0) break;

    for (const c of calls) {
      session.log.append({ t: "tool_call", ...c });
      const out = await tools.get(c.name).run(c.input, { sandbox, session, signal });
      session.log.append({ t: "tool_result", id: c.id, output: out });
    }
  }
  if (lease) { await captureAndLog(session, lease.sandbox); await lease.release(); }
}
```

Note `sandbox` is acquired lazily: a pure-conversation turn never rents a sandbox at all.

### 4.5 Tool

```ts
interface Tool<I> {
  name: string;
  schema: JSONSchema;
  run(input: I, ctx: ToolContext): Promise<ToolOutput>;
}
interface ToolContext {
  sandbox(): Promise<Sandbox>;   // lazy
  session: Session;
  signal: AbortSignal;
}
```

The builtin tools are only `bash`, `read`, `write`, `edit` — all working through `ctx.sandbox()`.
"Sub-agent", "plan mode", "approval" never enter core: a sub-agent is a tool that internally `fork`s the
session and calls `run` again.

## 5. Sandboxes and sessions are many-to-many

| Scenario | How |
|---|---|
| one session across many sandboxes | suspend/resume does it naturally; you can also explicitly `release` and `acquire` with a different image/provider |
| many sessions on one sandbox | a review-session and a fix-session on the same workspace use the same `affinity`; the provider returns the same instance, each session using its own cwd or a git worktree |
| a warm pool | the provider keeps prewarmed instances; `acquire` only `materialize`s, cutting cold start from minutes to seconds |
| swap provider | the event log is unchanged; only the `provider` argument changes — `local` for local dev, `firecracker` for the cloud |
| no sandbox | pure Q&A / read-only workspace (read straight from the git remote) rents nothing |

Protecting against concurrent writes to one sandbox is not in core: the materializer isolates via worktrees,
or the provider rejects a duplicate `affinity`.

## 6. Keeping the control plane thin

```
POST /sessions                { workspace, model }         → { id }
POST /sessions/:id/messages   { text }                     → 202
GET  /sessions/:id/events     (SSE / WS, supports since=)
POST /sessions/:id/fork       { atEventId }
POST /sessions/:id/suspend    → capture + release
```

No sandbox-related API. To see the sandbox, look at the `sandbox` events in the stream. The control plane is
itself stateless; session logs go to object storage or SQLite, and scaling out is just replicating loop
processes.

## 7. Extension points (all plain modules)

```ts
export default {
  tools: [myTool],
  systemPrompt: (ctx) => "...",           // fragment concatenation, not replacement
  onEvent: (ev, session) => {},           // audit / telemetry / approval interception
  providers: { myCloud: myProvider },
  materializers: { git: gitMaterializer },
} satisfies Extension;
```

How an approval flow is implemented: `onEvent` throws `NeedsApproval` on `tool_call`, the loop writes the
event as `pending` and suspends the session; after the user approves, an `approved` event is appended and it
continues. Core only needs to know "suspend/continue" — it doesn't know what approval is.

## 8. Comparison with a thick harness

| | Managed-Agent style | This design |
|---|---|---|
| session resume | restore the container | replay the log + re-materialize |
| swap runtime | not possible | change the provider argument |
| add a tool | change the platform | write a function |
| suspend cost | a running container or a snapshot | a git diff |
| many sessions, one workspace | usually unsupported | affinity + worktree |
| core size | platform-scale | ~1500 lines |

## 9. Tradeoffs and known costs

- **Cold start**: not binding a container means every resume has to materialize. Warm pools and snapshot
  providers mitigate it, but it's slower than "keep the container alive".
- **Non-git state**: installed deps, running services, databases are not in git. Handle via the `snapshot`
  capability or a `setup` script run by the materializer (a config file in the workspace, e.g. `.agent/setup.sh`).
- **Secrets**: injected only at `acquire`, never in the event log; tool_result must be redacted.
- **Concurrency on a shared sandbox**: core does no locking; it's delegated to the provider/materializer and
  must be documented clearly.
- **Large outputs**: tool_result must be truncated with the full text spilled to a blob, keeping only a
  reference in the log, or replay cost explodes.

## 10. MVP roadmap

1. `core/`: EventLog (JSONL), AgentLoop, ToolRegistry, the 4 builtin tools.
2. `sandbox/local`: run subprocesses directly; `materializer/git`.
3. CLI: end-to-end locally, with session suspend, fork, resume.
4. `sandbox/docker`: prove "same log, different provider".
5. A thin control plane (HTTP + SSE).
6. Warm pool + `sandbox/firecracker` or an e2b provider.
7. Extensions: sub-agent tool, approval hook.

Every step should keep core from growing. If a feature thickens core, first ask whether it can be an extension.

## 11. Sessions and sandboxes are N:N (finalized)

An early implementation had a session 1:1 with a workspace, the sandbox determined by the workspace affinity,
and one session with at most one sandbox at a time. This section fixes the relationship as N:N while still
holding the two principles: events are the only truth; the sandbox is only a lease.

### 11.1 Model

```
session ──1:N── session_environments(key, environment, workspace)
                       │  key = "main" is the primary environment (default tool target, subject of capture)
                       │  other keys are attached environments, e.g. "browser", "gpu"
                       ▼
workspace ──N:1 sandbox lease (affinity = workspace.id, at most one active lease at a time)
```

- **One session, many sandboxes**: a session attaches several environments, each renting its own sandbox.
  The builtin tools take an optional `env` argument, defaulting to `main`. The `sandbox.acquired` event
  carries `env`, and `workspace.captured` carries `workspace_id` and `env`; several coexisting needs no new
  event model.
- **Many sessions, one sandbox**: unchanged — sessions on the same workspace reuse via affinity, with the
  active lease mutually exclusive.
- **Sub-sessions**: `sessions.parent_id`. A sub-session owns a workspace forked from the parent (git: copy
  base + patch; dir: copy the directory), so it has its own sandbox and runs in parallel without stepping on
  the parent's files. When a sub-session ends, the parent receives `agent.thread_message_received` carrying
  the report plus a patch; the parent decides whether to apply it. Event names align with the Managed Agents
  multiagent shape.

### 11.2 Runtime

- run-turn holds a `Map<envKey, lease>`, leasing lazily; on finish it captures and releases each one.
- A plugin's `ctx.sandbox` also takes `env`; `ctx.agent.run(task, { isolated: true })` creates a sub-session
  and waits for it, rather than running a nested loop in the same sandbox.
- The runner has a concurrency degree (`RUNNER_CONCURRENCY`), or a parent waiting on a sub-session would
  deadlock on a single consumer.

### 11.3 Explicit non-goals

- No concurrent writes from multiple sessions in one sandbox: still guaranteed by affinity mutual exclusion.
- No cross-session "sandbox pool" lease sharing: sandbox reuse only happens within one workspace.
- No mounting one workspace onto two environments at once: an attached environment either brings its own
  workspace or forks the main one.

## 12. Sandbox idle / pause / resume

After a lease is released, the sandbox is not destroyed immediately but retired in two tiers, both thresholds
configurable:

```
busy ──release──► ready ──idle > SANDBOX_IDLE_TTL_MS──► paused ──idle > SANDBOX_PAUSED_TTL_MS──► destroyed
                    ▲                                     │
                    └──────────── next acquire auto-resumes ─┘
```

- **ready**: the container is still running; a session hitting the same workspace reconnects in seconds
  (`origin: reused`).
- **paused**: docker uses `pause` (the freezer cgroup freezes processes, keeping memory state and releasing
  CPU); the next `unpause` resumes in place with even background processes still alive. e2b uses the SDK's
  `pause` snapshot, likewise preserving memory state. Uniform semantics: the pause tier keeps state (files +
  processes), and only destroy actually reclaims. On the next acquire the manager `resume`s then `connect`s
  (`origin: resumed`). A provider without pause (local) is destroyed directly.
- **destroyed**: a later arrival rebuilds from the workspace ref (`origin: created`).

Ops entry points: `POST /v1/sandboxes/:id/pause` and `DELETE`, both executed by the runner's reaper on its
next pass; the API process never touches containers directly. The `sandbox.acquired` event carries an
`origin` field, so you can see whether each acquire was a create, a reuse, or a resume.

## 13. BYOC and BYOK

- **BYOC**: a `byoc` provider's sandbox runs on the user's own `pma worker`. The worker only makes outbound
  long-polls; the runner's exec / read / write / capture are relayed to the worker via Redis lists and the
  API, with results returning the same way. One worker key per environment, returned once at creation. A
  sandbox on the same workspace is judged alive by the worker heartbeat, and a non-git workspace stays on the
  worker's disk as `{kind:"byoc", worker, path}`. This is the self-hosted form of Managed Agents in this
  design; the harness and event model are entirely unchanged.
- **BYOK**: a provider's credential gains a `{type:"key"}` input; the API seals it with AES-256-GCM under
  `PMA_SECRET_KEY` before storing it, never returns the ciphertext on read, and the runner unseals it to
  register the provider. An operator's own key still uses the `{type:"env"}` reference.

## 14. Multi-agent

Referencing the pi ecosystem (tintinweb/pi-subagents, nicobailon/pi-subagents, pi-dynamic-workflows): they
are all "multi-instance" — a sub-agent is an independent session, isolation is by git worktree, orchestration
is a deterministic JS script, and child-to-parent communication is via intercom. The counterparts already
exist here, just renamed:

| pi ecosystem | This design |
|---|---|
| sub-agent as an independent session | a sub-session (`parent_id`), run concurrently on any runner |
| git worktree isolation | workspace fork, each with its own sandbox |
| `agent()` / `parallel()` / `pipeline()` scripts | `plugins/workflow`'s `run_workflow`, same script shape |
| intercom `contact_supervisor` | builtin `report_to_parent`; a question ends the sub-session's turn and the parent's reply arrives as the sub's next user message |
| agent types / frontmatter | `plugins/team`'s roles (editable in the store) |

Core only added the six `ctx.agents.*` capabilities and one builtin tool, with events aligned to Managed
Agents' `session.thread_created` and `agent.thread_message_sent/received`. Teams and workflows are themselves
entirely plugins.

## 15. Principals and ownership (multi-tenant, phase 1)

Rather than introducing `user_id`, use a polymorphic subject `principals(id, kind, ...)`: a user, an org, and
a service account are all a `kind` of it. Every top-level resource (agents / environments / workspaces /
providers / files / skills / memory_stores / sessions) gains an `owner_id → principals(id)` column. Today
`owner_id` always points at a `kind='user'` subject; tomorrow it points at a `kind='org'` one — no resource
table changes. Extending to orgs is adding rows and a table, not a whole-schema migration.

- **actor vs owner**: the actor is the authenticated caller (a principal); the owner scope is the resource's
  ownership boundary. In phase 1 owner == actor; with orgs, an `X-Org` header selects it after a membership
  check and it becomes the org subject.
- **auth**: `api_keys(token_sha256 → principal)`, `Authorization: Bearer <token>`. With `AUTH_REQUIRED=false`
  (default), a request with no token falls back to `PMA_DEFAULT_PRINCIPAL` (the schema-seeded `prc_local`), so
  the single-machine flow needs zero changes; `=true` enforces auth. The BYOC worker uses `x-worker-key` and
  bypasses principal auth.
- **ownership threaded through**: the API middleware puts `{actor, owner}` on the context; create routes
  stamp `owner_id`, and list/get/update/delete take the owner scope and add `WHERE owner_id=$n`, centralized
  in the repos in `src/infra/db.ts`. The runner/harness read as the system (no scope), because they process
  sessions of any owner; a sub-session and a forked workspace inherit the parent's `owner_id`.
- **authorization seam**: keep a functional check point — in phase 1 it's `resource.owner_id === actor.id`;
  with orgs it becomes "actor is a member of that org and the role allows it", with the call site unchanged.

**Extending to orgs (incremental)**: add `kind='org'` rows in `principals` + `memberships(member_id, org_id,
role)` + `X-Org` parsing, with resource tables and repo logic untouched.

**Phase 2 (done): owner-keyed isolation**
- **Containers never cross subjects**: `container_key` is prefixed with `owner_id`
  (`${owner}/${container_group}/${env}`), so when the manager reuses a container by key it never merges two
  subjects' mounts into one; shared containers only hold within one owner.
- **Sandbox ownership**: `sandboxes.owner_id` (ephemeral rows, nullable, no FK), written on acquire; the
  `/v1/sandboxes` ops view (list/get/delete/pause) filters by the caller's owner, invisible across subjects.
  The reaper still scans by provider as the system.
- **plugin_store subject isolation holds naturally**: `owner` (agent_id / workspace_id) is bound server-side
  from the session context; a plugin can only pass `key` + `scope`, and since each agent/workspace belongs to
  a unique subject, a plugin cannot reach another subject's data. Phase 2 additionally adds `scope="principal"`
  (owner = `session.owner_id`) for a tenant-wide plugin store.
- **Per-subject fetch allowlist**: `principals.fetch_allow` (a comma list or `*`); each run takes that
  subject's policy, falling back to the deployment-level `PLUGIN_FETCH_ALLOW`. It gates the runner's
  own egress (MCP servers); plugin egress happens inside the sandbox and is its `network`.

**Identity is a pluggable seam (isolation stays in the platform, identity goes to the business side)**. rethink
owns only the *isolation* boundary (every resource carries `owner_id`, enforced in the repos); it doesn't
define what "user"/"org" means. How a credential becomes a principal is decided by a `PrincipalResolver`
(`src/api/principal-resolver.ts`): the deployment points `PRINCIPAL_RESOLVER` at a module that default-exports
one, and the consuming business plugs its own identity in (a verified JWT/OIDC, a trusted gateway header,
mTLS, a per-tenant key). The resolver returns `{actor, owner?}`, and everything downstream sees only `owner`;
returning an `owner` different from `actor` is the org-scope slot. The built-in default is Bearer→`api_keys`;
`src/api/resolvers/trusted-header.ts` is a ready example (trusts an upstream gateway's `x-principal-id`, with
`x-org-id` selecting the owner). So there are two tiers to offer: principals for **soft isolation** of many
tenants in one deployment, and a separate stack for those who need **hard isolation**.

**Still deferred**:
- provider id is a global primary key, so a cross-owner name collides with 409 (providers are more like
  infrastructure; BYOK keys are sealed per row).
- API-key minting under `AUTH_REQUIRED=true` is still open to any authenticated actor; a real deployment
  should add an admin gate.
- Orgs (`kind='org'` + `memberships` + a role check) are phase 3, and should stay thin, hidden behind the
  resolver.

## 16. OpenAI Agents API compatibility layer

A thin adapter makes rethink speak the OpenAI Agents API session dialect, so showcase-grade code (like the
SRE "sev-bot") runs by pointing at rethink's base URL, and **binds to no cloud vendor**: the model resolves
to a rethink provider row (BYOK), the environment to a pluggable sandbox provider (local/docker/e2b/byoc).
The adapter is mounted at `/agents-api/v1` and is pure translation over the native engine; the one engine
addition is **client/function tools**.

- **Endpoints**: `POST /sessions` (create, `{agent, environment, input?, stream?}`), `GET /sessions/:id`
  (retrieve, with `info.required_actions`), `POST /sessions/:id` (continue), `POST /sessions/:id/tool_result`,
  `DELETE`, `GET /sessions/:id/events/stream`. Mounted under a prefix parallel to the native `/v1`, each with
  its own `auth()`.
- **Client/function tools (the core mechanism)**: `{type:'function',name,parameters}` is executed by the
  **caller**, not the sandbox. When the agent calls it, the turn stays alive and execute blocks on a
  **durable per-call result channel** (a Redis list, not lossy pub/sub); the caller POSTs `tool_result` and
  the same turn resumes, or on timeout (`CLIENT_TOOL_WAIT_MS`, default 5 min, < `RUN_TIMEOUT_MS`) it ends the
  call with a timeout error.
  - **The engine has no "pending"/"approval" concept (the pi philosophy)**: a client tool is just an ordinary
    `agent.tool_use` in the log whose result arrives late. `required_action` is derived entirely by the
    adapter from the log — an `agent.tool_use` whose name is one of the session's `client_tools` with no later
    `agent.tool_result` — surfaced via retrieve and the `agent.session.action_required` stream event. For real
    approval/permission, use the pi-style plugin `tool_call` hook (`block`/`reason`); that is the layer it
    belongs to, not core.
  - **Why not "a never-settling promise + abort"**: pi's loop bare-`await`s `tool.execute` with no signal
    race, so that would **deadlock** and leak the sandbox lease (the key trap found by adversarial review).
    So it mirrors the repo's proven `report_to_parent` pattern: execute always returns a real result, the
    loop unwinds normally, and the history stays valid for the LLM.
- **Tool types**: builtin names (`bash/read/write/edit`) pass through into the sandbox; `{type:'mcp'}` is
  connected for real by a server-side MCP-over-HTTP client (`src/harness/mcp.ts`, Streamable HTTP, gated by
  the fetch allowlist, failing soft), which lists and calls its tools. Its `authorization` / `headers` are
  sealed with `PMA_SECRET_KEY` before the session is stored (refused with 400 when no key is set), only the
  runner opens them (`src/infra/mcp-credentials.ts`), API output shows `"[redacted]"` markers — never the
  value or the ciphertext — and `migrate` reseals plaintext left by older versions. A server may instead be
  declared **without** credentials and authenticated from the session's vaults (§19), the model Claude
  Managed Agents uses. `transport.type:"stdio"` is refused (400) rather than silently ignored; `web_search` maps to the existing
  `plugins/web-search` pi plugin (`COMPAT_WEBSEARCH_PACKAGE`, needs `network=bridge`);
  `multi_agent` maps to the team plugin (`COMPAT_TEAM_PACKAGE`, with `max_concurrent_subagents` advisory);
  `programmatic_tool_calling` stays accepted-and-ignored.
- **Stream events**: native deltas/events are re-encoded to OpenAI names (`response.output_text.delta`,
  `session.turn.item.added` with `function_call`, `agent.session.action_required`,
  `agent.session.turn.completed`, `turn.failed/cancelled`).
- **SDK**: `src/api/routes/compat/sdk/` provides a zero-dependency `client.beta.agents.sessions.*` client
  that auto-runs handler-backed function tools and returns the result; a call with no handler is handed back
  to the caller as a `required_action` (sev-bot's approval gate).
- **MVP boundaries**: webhook delivery of `action_required` is not built (SSE + retrieve cover it);
  `programmatic_tool_calling` is not built (accepted-and-ignored); `input` is string-only; cold resume across
  idle is covered by the keep-alive long-poll (approval completes within the window).

### 16.1 Official OpenAI SDK surface (`/openai/v1`)

Alongside the hand-written showcase adapter above, `src/api/routes/compat/openai-agents.ts` serves the
**exact contract of the official `openai` SDK's Agents API** (`client.beta.agents.sessions.*`), so real
SDK code runs against `baseURL: "<host>/openai/v1"` unchanged. It matches the SDK's paths verbatim
(`POST/GET/DELETE /agents/sessions`, `GET /agents/sessions/{id}`, `POST /agents/sessions/{id}` update,
`GET /agents/sessions`, `POST/GET /agents/sessions/{id}/events`), the `AgentSession` object
(`object:"agent.session"`, `status: idle|in_progress|requires_action|failed`, top-level
`required_actions[]` with the SDK's `{arguments, call_id, name, turn_id, type:"function_call"}` shape),
and the `agent.session.input.{message,tool_result,cancel}` event union — all as a pure projection over
the native event log (reusing `translate.ts` and `requiredActions`). `test/openai-sdk.test.ts` drives the
**real `openai@7.15.0`** (aliased `openai7`) with a capturing `fetch`, asserting the SDK hits our paths,
our projection parses in the SDK, and the SDK's request bodies are what our mapper consumes — the
anti-drift check (like OMA's SDK audit). **Phase 1b** adds streaming: `GET /agents/sessions/{id}/events` with `Accept: text/event-stream`
(what `sessions.stream()` subscribes to) projects the native event log into the exact
`agent.session.turn.*` SSE sequence the SDK's `TurnState` drives on — `turn.created`
(`turn.subagent_id === null` sets the turn id), `turn.item.added` with an `item.type: "function_call"`
(a pending tool call the SDK's `toolHandlers` run, result submitted back through `POST .../events`),
and a `turn.completed` + `agent.session.idle` (or `agent.session.failed`) terminal. `src/api/routes/
compat/openai-stream.ts` holds the projection; the stream starts at the current tail (subscribe-before-
input) so a fresh turn is never preceded by a replayed prior turn. `test/openai-sdk.test.ts` drives the
real `sessions.stream(id, {input, toolHandlers})` over our projection and asserts the SDK runs the
handler with our item's arguments, submits the result, and terminates — no server needed.
**Phase 1c** adds the read projections `GET /agents/sessions/{id}/items` (event log → messages /
function calls / function-call outputs) and `GET .../turns[/{turnId}]` (one `Turn` per
`status_running`, closed by `status_idle`).

**Phase 2** adds `create({ stream: true })` (POST /agents/sessions returning the turn's SSE straight
from create, verified live), **subagents** (`client.beta.agents.sessions.subagents.*`) — our child
sessions (`parent_id`) projected into `agent.session.subagent` with their own `items`/`turns` (reusing
`toItems`/`toTurns` on the child's log) — and **artifacts** (`client.beta.agents.sessions.artifacts.*`):
a session's produced files read straight from its captured `dir`/`local` workspace (`src/infra/
artifacts.ts`, path-confined, no sandbox lease), listed / retrieved / streamed as content / deleted.
The API mounts the `workspaces` volume to read them. Verified live: a run wrote `report.txt`, then
`artifacts.list` + `artifacts.content` returned it.

**The whole Agents API surface is now covered** (sessions, events, items, turns, subagents, artifacts,
vaults) and every resource group has been exercised live with the real `openai@7.15.0`. The contract is
derived by reading the pinned SDK's TypeScript declarations (`npm pack openai@7.15.0`), not guessed.

**Verified live** against the running stack (rebuilt API): the real `openai@7.15.0` SDK created a
session, ran `sessions.stream()` with a `get_time` toolHandler, and the actual model called the
function tool — the SDK ran the handler, submitted the result through `POST .../events`, and the model
answered from it; `items.list`/`turns.list` returned the projected `message / function_call /
function_call_output / message` items and one `completed` turn. (`AUTH_REQUIRED=false` runs as the
default principal when no `Authorization` header is sent; the SDK always sends a bearer, so a real key
is needed under `AUTH_REQUIRED=true`.)

## 17. The three layers, and who owns each

The system is three layers, each an independent isolation domain that can be operator-run or
tenant-owned. This is the reference mental model; plugins (§18) run in layer 3.

| Layer | Role | In the code | Anthropic split | Can be owned by |
|---|---|---|---|---|
| **1. Operator service** (control plane) | API, run queue, event log (truth), DB, provider registry, tenancy/auth, wake, sandbox provisioning policy | `src/api/*`, `src/infra/{queue,pubsub,db,events}.ts` | control-plane (`wake`/`getSession`/`emitEvent`/`provision`) | the operator |
| **2. Brain** (runner / harness) | runs the agent loop, folds events → context, dispatches tools, dispatches hooks to the plugin host and serves its `ctx` calls | `src/runner/*`, `src/harness/*` | the harness | operator (shared) **or the tenant** |
| **3. Hands** (sandbox) | executes commands/tools **and all plugin code** (the plugin host); pluggable provider | `src/sandbox/*` (local/docker/e2b/byoc) | agent-behavior `execute` | operator or the tenant (BYOC) |

Boundaries between the layers are already interfaces, so each is separately deployable:

- **Service ↔ Brain**: the event log + run queue (`RunQueue`/`Bus`, redis/postgres/memory backends).
  The brain never shares memory with the service; it consumes jobs and appends events.
- **Brain ↔ Hands**: the `SandboxProvider` interface. The brain holds only `ctx.sandbox`; the hands
  can be a sibling container, a cloud sandbox, or the tenant's own worker (BYOC).

**Each layer, independently ownable:**

- **Hands**: done — `byoc` provider runs the sandbox on the tenant's own worker.
- **Brain**: the runner is already a stateless process that can be deployed separately and scaled by
  running more of them (they share one consumer group). The one missing piece for a *tenant-owned*
  brain is **per-tenant run routing**: a runner scoped to a set of owners so a tenant's own runner only
  handles that tenant's sessions (`RUNNER_OWNERS`, with the job tagged by `owner_id`). The Postgres
  queue makes this a `WHERE owner_id = ANY(...)` filter; Redis would use a per-owner stream. With that,
  a tenant runs their own brain runner (their own agent-behavior plugins, their own model keys) against
  the operator's service, executing on their own hands sandbox — "the brain belongs to the user".
- **Service**: the operator's control plane; multi-tenant via principals + owner-scoped data.

**Plugins are not a fourth layer, and they do not run in the brain.** Plugin code — hooks, tools,
commands — executes in the hands: a host process inside the session's sandbox, one per run. The
brain keeps the loop and the decision points; it sends each hook event to that host and applies the
typed result. This keeps third-party code out of the process that holds model keys and the database,
with one mechanism (the sandbox) instead of a second, weaker one (a permission-restricted process).

## 18. How plugins customize the agent loop

The agent loop (`src/harness/run-turn.ts`) is a **fixed skeleton the brain owns**: assemble context →
request model → stream → dispatch tools → collect results → repeat, with compaction / retry / abort
woven in. A plugin never replaces the loop; it attaches at **typed decision points**. This is what
keeps the loop governable (`PLUGIN_ALLOW`), upgradable (the point is a versioned contract, not the
guts), and event-sourced (every change lands as an event, so replay still explains the state). A
plugin that genuinely wants a different loop owns its own runner (§17), it does not fork the core.

Where a plugin's code runs is fixed — the sandbox (§17) — so the only thing that distinguishes
plugins is **reach**, what they act on: the **hands** (the sandbox's files, processes and network,
directly or via `ctx.sandbox`) or the **brain** (`ctx.store`/`events`/`model`/`agents`/`session`,
each an RPC the runner serves and scopes to the session). Consequences of the fixed placement:

- A session with plugins leases its main sandbox at run start: `input`, `before_agent_start` and
  `context` fire before the first model request, so the lease cannot be lazy.
- The host is per run. In-memory plugin state does not outlive the run; `ctx.store` does.
- `ctx.fetch` is local to the host; egress policy is the environment's `network`.
- Every provider must be able to run a long-lived process with stdin (`Sandbox.spawn`).

### 18.1 Two shapes of decision point

Every hook (`src/plugins/api.ts`) is one of two shapes, chosen per point:

- **Middleware (compose, many):** `input`, `context`, `tool_call`, `tool_result`, `turn_end`.
  Handlers run in registration order, each seeing the event as modified by earlier ones; results
  merge (text-ish fields accumulate, `block`/`cancel` short-circuit — `host.ts`). Many plugins stack.
- **Override / provider (answer-or-default, single-owner):** the loop asks "does anyone want to
  supply this?" — the *first* plugin to answer wins, a later one is ignored with a warning
  (`OVERRIDE_FIELDS` in `host.ts`), and if none answer the built-in default runs. This is how loop
  *strategy* becomes pluggable without a plugin owning the whole loop.

`before_compact` is the reference override point. Because history is an event log (compaction
persists only `{ summary, first_kept_seq }`), a plugin owns the parts that carry meaning — `summary`
(compute it with `ctx.model`/`ctx.events`, skipping the built-in summarizer) and `keepRecentTokens` —
while the **cut point stays the harness's** (it must keep `tool_call`/`tool_result` pairs intact).
`plugins/compactor` is the worked example; new override points (retry, model-request middleware)
follow the same convention. Adding a decision point is a deliberate, versioned contract extension —
never expose the loop's mutable internals, and do not add hooks speculatively.

### 18.2 What of pi's extension surface we carry, and what we do not

The pi-compat adapter (`src/plugins/pi-compat.ts`) maps a pi extension onto this system. The split is
principled, not incidental:

- **Carried well** — the agent-behavior core: `registerTool`; `on(tool_call | tool_result | input |
  before_agent_start | turn_start | turn_end | session_start | session_shutdown | context |
  session_before_compact)`; `exec` (→ `ctx.sandbox`); sub-agents (→ `ctx.agents`, richer than pi's).
  A pi compaction extension's `{ compaction: CompactionResult }` maps to our `summary` override.
- **Deliberately unsupported, and correct to be:**
  - *All TUI / interactive* — `ctx.ui.*`, `registerMessageRenderer`/`EntryRenderer`/
    `MarkdownTransformer`, `registerShortcut`, `registerFlag`, `setLabel`, `model_select` /
    `thinking_level_select`, `user_bash`, `ui_prompt_*`. The server is headless.
  - *`registerProvider` / OAuth / `login`* — provider credentials stay on the runner and never enter
    the sandbox where plugins run; providers are operator infrastructure (layer 1), DB-configured.
  - *`sessionManager`, `session_before_switch`/`_fork`/`_tree`, `project_trust`* — interactive
    session-file management; our sessions are event logs managed by the platform, and trust is
    `PLUGIN_ALLOW` governance, not an interactive prompt.
- **Reworked, not dropped:** mid-run **model and tool-set switching** is a pma-native capability —
  `ctx.session.setModel("provider/id")` / `ctx.session.setActiveTools(names)`, applied on the next
  turn via pi's `AgentLoopTurnUpdate` (model, context, tools), with compaction and the context-window
  budget following the new model. pi's own `setModel` / `setActiveTools` (context-free methods on the
  API object) are not mapped — like `sendMessage`, they assume a single ambient session the multi-session
  host does not have; the capability is reached through `ctx.session` instead.

## 19. Vaults (per-principal secret injection)

Vaults close the credential gap against Claude Managed Agents / the OpenAI Agents API. A **vault** is a
named, per-principal container of **encrypted secrets**; a session lists `vault_ids`, and at run time
the harness decrypts those secrets and injects them into every sandbox the session leases as
environment variables. Secrets are **write-only**: the API returns a credential's name and metadata,
never its value.

- **Storage** (`src/infra/db.ts`): `vaults` + `vault_credentials` tables; each secret is sealed with
  the existing BYOK cipher (`src/infra/secrets.ts`, AES-256-GCM, `PMA_SECRET_KEY`) — no new crypto.
  `vaultSecrets(owner_id, vault_ids)` decrypts an owner's vault secrets into an env map.
- **Injection** (`SandboxRequest.secrets`): the isolating providers already inject at container create
  (`docker`/`e2b`); `local` now injects into each command's env too (via `addMount`). `run-turn`
  computes the session's vault secrets once and passes them on every `acquire`.
- **API**: native `/v1/vaults` (+ `/:id/credentials`), and the official SDK surface
  `client.beta.agents.vaults.*` at `/openai/v1/vaults` (+ `/:id/credentials`). `AgentSession.vault_ids` is
  populated and session create accepts `vault_ids`.

### 19.1 Credential kinds

A credential is one of two things, told apart by its `kind` (`src/api/routes/vaults.ts` normalizes every
accepted body into one shape, so all three surfaces agree):

- **`environment_variable`** — injected into the session's sandboxes as `name=value`. Written either as
  the short `{name, value}` or as CMA's `{auth:{type:"environment_variable", secret_name, secret_value}}`.
  Unlike CMA, the value really is in the sandbox environment (CMA substitutes a placeholder at egress, so
  its agent never sees the secret); `networking.allowed_hosts` and `injection_location` are therefore not
  honored and a declared host list does not restrict where the value can travel.
- **`static_bearer` / `mcp_oauth`** — an MCP credential keyed by `mcp_server_url`, sent by the runner to
  that server and never placed in the sandbox. Both CMA and the OpenAI SDK model these identically. The
  `mcp_oauth` refresh block is stored sealed but **not yet refreshed**; the access token is used as given.

**Which credential a server connects with** (`resolveMcpCredentials`): an explicit `credential_id` on the
tool declaration, else the server's own sealed credentials (the OpenAI inline `transport.authorization`
shape), else a credential whose `mcp_server_url` matches the server URL — normalized as CMA normalizes it
(scheme and host lowercased, a default port and trailing slashes dropped; a different path, subdomain or
real port does not match). Vault credentials arrive in `vault_ids` order, so the first vault with a match
wins. Nothing matched means the server is called unauthenticated, which is what a public MCP server wants.
Declared headers always travel along; only the identity is resolved. A `credential_id` is validated at
session create, so a typo fails loudly instead of silently connecting as nobody.

Credentials are read **per run**, not baked into the session, so rotating one reaches a session that
already exists — the property the CMA credential lifecycle promises. One credential per server per vault
is enforced by a partial unique index: a second one would make the match ambiguous.

- **Verified live** (real `openai@7.15.0`, a token-checking MCP server): a session declaring the server
  with no credentials of its own called its tool with the vault's bearer (4 authorized requests, 0
  rejections) and the model returned the server-held secret; the token appeared in neither the credential
  response nor the session. With a wrong token stored, the server 401s and the model does not get the
  secret; **rotating the credential in place** then let the *same* session succeed on its next turn, with
  no restart. Earlier: the `environment_variable` path, where the model read the value with `echo $MY_SECRET`.

Still missing against CMA: OAuth refresh (plus `mcp_oauth_validate`), archival as distinct from delete,
credential webhooks, and egress substitution for environment variables.

## 20. Environment lifecycle & BYOC reconnect

The OpenAI stream projects a sandbox lease into `agent.session.environment.ready` (from our persisted
`sandbox.acquired` event), so the SDK sees the environment come up during a turn — verified live (it
appears in `sessions.stream()` before the first tool result).

**BYOC reconnect** matches the SDK's `environment_connection` semantics end to end:

- **Pause** (`src/runner/main.ts` `pauseIfDisconnected`): before a run, if the session's environment is
  `byoc` and no worker is live (`anyWorkerAlive`), the runner appends `session.environment_disconnected`
  and skips the run — instead of hanging on `acquire` or terminating. The session then reads as
  `requires_action` with `{ type: "environment_connection", environment_id }` (derived in
  `environmentActions`), and the stream emits `agent.session.environment.failed` +
  `agent.session.requires_action`.
- **Resume** (`src/api/routes/worker.ts`): a worker's poll is a heartbeat; on a *fresh* (re)connect the
  route marks the worker alive first (so the runner's re-check wins the race), then `resumeEnvironment`
  re-enqueues the environment's idle sessions that are waiting on a reconnection. The re-run passes the
  pause check and proceeds; a later `session.status_running` clears the pending action.
- **Verified live**: a `byoc` session with no worker paused as `requires_action` /
  `environment_connection`; a worker poll (reconnect) resumed it and the run completed —
  `environment_disconnected → status_running → status_idle`, final status `idle`, `required_actions: []`.

The pending action clears on `session.status_running` (run resumed past the pause), not on
`sandbox.acquired`, because a toolless run completes without ever leasing a sandbox.

## 21. Three dialects, one engine — and where they diverge

rethink speaks its own API plus two vendor dialects, all over the same engine (events as truth,
sandbox leases, principals, vaults). No vendor SDK is imported by the server and no request leaves the
deployment; each surface is a translation at the edge.

| Surface | Mount | Client |
| --- | --- | --- |
| native | `/v1` | `pma` CLI, your own code |
| OpenAI Agents API | `/openai/v1` | `new OpenAI({ baseURL: "<host>/openai/v1" })`, `client.beta.agents.*` |
| Claude Managed Agents | `/anthropic` | `new Anthropic({ baseURL: "<host>/anthropic" })`, `client.beta.{agents,sessions,vaults}.*` |
| legacy showcase | `/agents-api/v1` | kept for existing callers; frozen |

The two vendors model the same thing, which is why one engine can serve both: a reusable agent that
names its MCP servers and holds no secrets, a session that attaches vaults and carries the run, an
append-only event log, and tool calls the caller may have to answer. They disagree on spelling
(`instructions` vs `system`, POST-vs-POST-only updates, `{data, has_more}` vs `{data, next_page}`,
`function_call` vs `custom`), which is translation, not incompatibility.

### 21.1 What each dialect covers

**OpenAI (`/openai/v1`)** — agents (create/retrieve/update/list/delete), sessions (create incl.
`agent_id` + inline overrides, stream, retrieve/update/list/delete), events (submit + list + SSE),
items, turns, subagents (+ items/turns), artifacts, vaults + credentials (create/retrieve/rotate/
list/delete). Item kinds are projected honestly: only a tool the caller declared is a `function_call`
(the kind the SDK answers), MCP calls are `mcp_call`, `bash` is `command_execution`.

**CMA (`/anthropic`)** — agents (create/retrieve/update/list/archive/versions, `agent_toolset_20260401`
/ `mcp_toolset` / `custom`), sessions (create with `agent_with_overrides`, retrieve/update/list/
archive/delete), session events (send/list/SSE, named in the `event:` line), threads over sub-agent
sessions, vaults + credentials (create/retrieve/rotate/list/archive/delete), environments, memory
stores. `mcp_toolset` allow lists become `allowed_tools`, deny lists become `denied_tools`, a `custom`
tool is a client tool, and `permission_policy: always_ask` is enforced (§21.3).

Both are verified against the vendors' real SDKs, driving the router: `openai@7.15.0` and
`@anthropic-ai/sdk@0.123.0`.

### 21.2 What cannot be made compatible

These are not gaps to fill later; they are places where the vendor API describes something this engine
deliberately is not. Each is refused at the edge (400 with the reason) or reported in the agent's
`unsupported` list, never accepted and quietly dropped.

| Vendor feature | Why not |
| --- | --- |
| **Vendor model ids** (`claude-opus-5`, `gpt-…`) | A model here resolves through rethink's provider table; a bare vendor id only works if a provider row is named that way, or via `COMPAT_MODEL_MAP`. Self-hosting means you bring the model. |
| **`budget` / list cost** (CMA) | Billing in currency is an Anthropic-hosted concept. rethink meters tokens (`session.usage`) and has no price list. |
| **Outcomes** (`user.define_outcome`, `span.outcome_evaluation_*`) | Supported, but by a plugin rather than the engine — see §21.4. A file rubric, `span.outcome_evaluation_ongoing`, and the `failed`/`interrupted` results are not produced. |
| **`session.usage` in the CMA SSE allowlist** | The 0.123.0 SDK drops the frame; it is in `events.list` instead (a vendor SDK bug, not ours). |
| **Anthropic skills / `skill_id`** (`xlsx`, …) | Anthropic-hosted skill artifacts. rethink has its own skills API with its own ids. |
| **`model.speed` / `inference_geo`** | Knobs of Anthropic's inference fleet. |
| **Agent versions as history** (CMA) | rethink keeps one agent row; `version` increments and `versions.list` returns the current one. A session snapshots its agent, so an old session is unaffected by an edit — the guarantee versions exist for. |
| **Hosted environment templates, files, packages** (OpenAI `environments.templates`, CMA `packages`/`networking.allowed_hosts`) | An environment here is a sandbox provider (local/docker/e2b/byoc) plus a workspace. Package lists and per-host egress rules belong to the image and the network you run. |
| **`environment_variable` credentials as egress substitution** (CMA) | Ours are injected into the sandbox as real env vars, so the agent can read them. CMA substitutes a placeholder at egress; without that, `networking.allowed_hosts` and `injection_location` cannot be honored and are not accepted as if they were. |
| **`mcp_oauth` refresh** | The refresh block is stored sealed but never used; the access token is sent as given, and `mcp_oauth_validate` is not implemented. |
| **stdio MCP servers** (OpenAI) | The MCP client is HTTP-only, and a stdio server would run beside the runner, outside the sandbox that is supposed to confine it. Refused, not ignored. |
| **`tool_search`, `programmatic_tool_calling`** (OpenAI) | Accepted so an agent definition round-trips; never run. |
| **`glob` / `grep`** (CMA toolset) | No rethink builtin; the agent does the same with `bash`. |
| **`system.message` mid-conversation** (CMA) | rethink changes the system prompt with `PATCH /v1/sessions/:id`, which applies from the next turn. |
| **Webhooks** (both) | Not implemented; subscribe to the event stream instead. |
| **`input_image` by URL** (OpenAI) | Images are referenced as uploaded files (`{type:"image", source:{type:"file", file_id}}`) so the bytes are the deployment's, not a URL the runner must fetch. |
| **Memories under a store** (CMA `memories`, `memory_versions`) | A rethink memory store is a mounted directory the agent edits, versioned as a workspace ref — not a path-addressed document API with preconditions and redaction. |
| **`file` / `github_repository` session resources** (CMA) | A file is attached to a message (`{type:"document", source:{type:"file", file_id}}`), and a repository is the environment's workspace (`{kind:"git", remote}`). Both exist; they are declared elsewhere. |
| **`always_ask` on sandbox tools** (CMA) | Confirmation is implemented for MCP tools, where the call leaves the deployment. A sandbox tool is already confined by the sandbox, and holding every `bash` would make the loop unusable. |

### 21.3 Outcomes are a plugin, and that is the point

CMA's outcomes — "define what done means, grade the run against it, send the agent back until it is
met" — are a behavior of the agent loop, which is exactly what this project puts in plugins rather
than in the engine. `plugins/outcome` implements the whole loop with the ordinary hooks: `context`
puts the rubric in the system prompt, `session_end` gathers evidence with a read-only sub-agent
(`ctx.agent.run`), judges it (`ctx.model.complete`), and on "needs revision" sends feedback back as a
user message (`ctx.session.send`) — which simply starts the next run. The iteration counter and the
verdicts live in `ctx.store`.

The dialect is then a thin wiring on top: `user.define_outcome` writes the plugin's store record at
the session's workspace scope and attaches `COMPAT_OUTCOME_PACKAGE` to that session's agent snapshot;
the plugin records each verdict as a **structured note** (`plugin.message` with `data`), which the CMA
layer projects into `span.outcome_evaluation_start` / `_end`; and `session.outcome_evaluations` reads
the same store record. The plugin knows nothing about Anthropic's API — a second surface would project
the same notes its own way.

Verified live: an agent told only to "create greet.sh" was graded against a rubric that also demanded
a README, came back `needs_revision` ("README.md is missing"), was sent back automatically, and the
second evaluation returned `satisfied` — two turns, four evaluation spans, no client involvement.

What the plugin does not reproduce: a `file` rubric (pass the text), `span.outcome_evaluation_ongoing`,
the `failed`/`interrupted` results, and per-evaluation `usage` (the judge's tokens land in the
session's usage, unattributed). One outcome per session.

### 21.4 Tool confirmation

CMA defaults MCP tools to `always_ask`, so honoring it is a correctness matter: a compat layer that
runs a tool the caller meant to gate has silently escalated privilege.

The engine holds the call (`agent.tool_confirmation_required`) and waits on the same durable per-call
channel a client tool's result uses (`confirm:<tool_use_id>`), so it works on every messaging backend
and unwinds like any other tool: an allow runs it, a deny returns a tool error carrying the caller's
message, and no answer inside `CLIENT_TOOL_WAIT_MS` fails that call rather than hanging the run. In
the CMA projection the call is announced with `evaluated_permission: "ask"`, the session reads as
`session.status_idle` with `stop_reason.requires_action`, and `user.tool_confirmation` resumes it.

One honest difference: the rethink session row stays `running` while it waits, because the run is
parked inside the loop rather than torn down. The dialect's clients see the idle/requires_action pair
they wait for; `GET /v1/sessions/:id` on the native API shows `running`.
