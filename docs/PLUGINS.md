# pma plugins

Third-party code extends an agent through a small API. The design rule is **plugin code never runs
on the runner**: hooks, tools and commands all execute in a host process inside the session's own
sandbox, one per run. The sandbox is the security boundary, so there a plugin is an ordinary program
— it may use Node's `fs`, `child_process` and `net`, and sees exactly what the sandbox sees. What
lives outside the sandbox (the store, the model, the event log, sub-agents, the session) is reached
through `ctx`, whose calls go back to the runner and are scoped to this session.

## Package

```
my-plugin/
  package.json      { "pma": { "plugins": ["./index.ts"], "skills": ["./skills"], "prompts": ["./prompts"] } }
  index.ts          export default function (p: PluginAPI) { ... }
  skills/<name>/SKILL.md   (pi layout, frontmatter name/description)
  prompts/<name>.md
```

## Is it actually usable?

Two runs, both against a live stack, judging from the event log — the tool was called, the hook fired,
the webhook arrived:

- `node scripts/e2e-plugins.mjs` — through the API. **13 pass · 2 skip · 0 fail**
- `node scripts/e2e-plugins-cli.mjs` — every step through the `pma` CLI (`agents create --packages`,
  `sessions create --packages`, `sessions packages add`, `session send --wait`, `session events`),
  so a client that builds the wrong request fails even when the server is fine. **14 pass · 2 skip · 0 fail**

`web-search` is skipped for want of a Bing key; `compactor` needs a context overflow, covered by the
harness compaction tests and verified separately against a small-context model.

## Finding one

`GET /v1/plugins` is the catalogue of what this deployment ships, each entry carrying the source
string to attach and whether `PLUGIN_ALLOW` accepts it. `pma plugins [query]` prints it; in the TUI, `/plugins` lists what the session has plus what
is available, and `/plugins add` (no argument) opens a picker.

Only bundled plugins can be enumerated — an npm scope or a git host is not a list anyone can read, so
those you attach by source. `PLUGIN_CATALOG_DIR` points at the directory (default: the repo's own
`plugins/`, the same path on the api and the runner in the standard deployment).

## Attaching a plugin

A package source is `npm:<pkg>`, `git:<url>[@ref]`, or an **absolute path on the runner** (a relative
path is refused by the request that declares it, not by the run that would load it). Sources are
installed once per agent into `PI_AGENT_ROOT/<agent_id>` and cached by the source list; the runner
only installs and bundles them — it never imports plugin code.

Three moments, because they answer different questions:

| Where | Command | When you want it |
|---|---|---|
| on the agent | `pma agents create x qoder/kmodel --packages /app/plugins/outcome` (or `agents update`, which replaces the whole list) | the plugin is part of what this agent *is* — every session gets it |
| on one session, at create | `pma sessions create --agent A --env E --packages npm:pma-plugin-outcome` (adds to the agent's own; in the TUI, `/plugins add` before a session is remembered for the one your next message starts) | this run needs something extra; the saved agent is untouched |
| on a running session | `pma sessions packages add <sess> /app/plugins/outcome` (`remove`, `list`) | the user decided mid-conversation. Live from the session's next turn — every run starts its own host from the session's current package list |

The session is where a person actually works, so the last two exist: you should not have to redefine
an agent to try a plugin. Detaching is the same call with `remove`, and both are recorded as
`session.updated` events, so the log says when the session's capabilities changed.

Whichever route, the package must pass the deployment's allowlist, `PLUGIN_ALLOW` (default `*`;
docker-compose ships `/app/plugins/`, i.e. bundled plugins only). It decides what may be installed —
where the code runs is not a choice. A blocked package fails with a message naming the list.

## API (`src/plugins/api.ts`)

```ts
export default function (p: PluginAPI) {
  p.registerTool({ name, description, parameters /* typebox */, async execute(input, ctx) { return "text" | { content, isError } } });
  p.registerCommand({ name: "goal", description, async handler(args, ctx) { return { reply?, send? } | "reply" } });   // "/goal ..." in a user message
  p.on("<hook>", (event, ctx) => result | undefined);
}
```

### Hooks (modelled on pi's extension events)

| hook | when | may return |
|---|---|---|
| `input` | a user message is about to enter the session (trigger, steer, or sub-agent brief) | `{text}` rewrite · `{cancel:true}` swallow |
| `before_agent_start` | once per run, before the first model request | `{systemPrompt \| appendSystemPrompt, injectMessage}` |
| `context` | before every model request; carries `contextTokens` / `contextWindow` | `{appendSystemPrompt}` (this request only) |
| `model_request_start` / `model_request_end` | around each provider call; end carries usage | — |
| `message_end` | the assistant produced a message: text, thinking, tool calls | — |
| `tool_call` | before a tool runs | `{block, reason}` · `{input}` rewrite |
| `tool_result` | after a tool ran | `{content, isError}` rewrite — `content` is `ToolResultContent[]` (text + inline-image blocks); composes as middleware |
| `turn_start` / `turn_end` | per model turn; end carries `toolCalls` | `turn_end`: `{stop, reason}` |
| `before_compact` / `after_compact` | around context compaction | `before`: `{cancel}` · `{instructions}` steer the summarizer · **override:** `{summary}` replace it, `{keepRecentTokens}` change the keep budget |
| `sandbox_acquired` / `sandbox_released` / `workspace_captured` | sandbox lifecycle | — |
| `session_start` / `session_end` | per run; end carries `stopReason`, `turns` | — |
| `error` | a run failed | — |

**Two shapes of hook.** Most are **middleware**: handlers run in registration order, each sees the
event as modified by earlier ones (`input.text`, `tool_call.input`), text results (`appendSystemPrompt`,
`instructions`, `reason`) accumulate, and decisions (`block`, `cancel`, `stop`) are final once made —
so plugins stack. A few carry **override** fields (`before_compact`'s `summary` / `keepRecentTokens`):
these are single-owner — the *first* plugin to set one wins, a later one is ignored with a warning
(`OVERRIDE_FIELDS` in `host.ts`), so two plugins never silently fight over the loop's strategy, and if
none answer the built-in default runs. This is how loop *behavior* (compaction, and future retry /
model-request points) is pluggable without a plugin owning the whole loop. See DESIGN.md §18.

### Commands

`registerCommand({name, handler})` makes `/name args` in a user message run the handler instead of the
model. The handler's `reply` is persisted as `plugin.message` (shown to the user, never sent to the model);
`send` forwards a rewritten prompt to the model. Without `send` the turn ends after the reply.

`ctx` capabilities:

| capability | what it does | where it runs |
|---|---|---|
| `ctx.session.note(text, data?)` | persist a note for the user (`plugin.message`; not model context). `data` is an optional machine-readable payload a surface can project instead of parsing the text | runner |
| `ctx.session.send(text)` | queue a user-role message: steers the running turn or starts the next run | runner |
| `ctx.session.interrupt()` | abort the current run | runner |
| `ctx.session.setModel("provider/id")` | switch the model for the rest of the run (next turn onward); compaction + context budget follow it | runner |
| `ctx.session.setActiveTools(names)` | restrict the tools exposed to the model (next turn onward); pass all names to reset | runner |
| `ctx.sandbox.exec / readFile / writeFile` | the session's sandbox through the provider, workspace-confined; `{env}` reaches the session's *other* environments. For the main one, plain `node:fs` / `child_process` also work | runner → sandbox |
| `ctx.store.get / set(key, value, "agent" \| "workspace")` | JSON KV in Postgres (`plugin_store`) | runner |
| `ctx.model.complete(prompt, {system, maxTokens})` | one-shot completion with the session's model | runner |
| `ctx.agent.run(task, {system, maxTurns, tools})` | a sub-agent loop with the builtin tools in the same sandbox; returns its final text | runner + sandbox |
| `ctx.agent.run(task, {isolated: true, env?})` | a real child session on a fork of the workspace with its own sandbox (runs on any runner slot); returns `{report, patch?, sessionId}` and records thread events on the parent | runner + child sandbox |
| `ctx.agents.spawn(task, {role, name, system, model, tools, env, shareWorkspace, maxTurns})` | start a child session and return a handle immediately (parallelism) | runner |
| `ctx.agents.wait(h, {timeoutMs, untilQuestion})` · `status(h)` · `list()` | join / inspect children: `{finished, stopReason, lastReport, updates[], pendingQuestion?}` | runner |
| `ctx.agents.steer(h, text)` · `reply(h, questionId, text)` · `stop(h)` · `patch(h)` | talk to a child, answer its question, stop it, fetch its git patch | runner |
| `ctx.sandbox.*(…, {env})`, `ctx.sandbox.envs()` | target one of the session's attached environments | runner → sandbox |
| `ctx.fetch(url, init)` | HTTP from inside the sandbox, on its network (30s timeout, body capped at 200k chars). Needs `network: "bridge"`; with the default `none` it fails | sandbox |
| `ctx.log(...)` | runner log | runner |

Skills and prompt templates are listed in the system prompt and loaded on demand with a builtin
`skill` tool, so the model never needs a filesystem path.

## Where plugins run: in the sandbox

There is one placement. When a session has plugins, the run leases its main sandbox up front (hooks
fire before the first model request, so it cannot be lazy), uploads a bundle — the host sources,
typebox and the packages — to `/tmp/pma-host/<hash>` (outside the workspace, so captures never
include it; an already-unpacked bundle is reused), and starts `node src/plugins/host.ts` there. The
host lives for that run and is stopped when the sandbox is released.

| | |
|---|---|
| hooks / tools / commands | all run in the in-sandbox host process, in registration order |
| plugin's own `fs` / `child_process` / `net` | allowed — confined by the sandbox itself (docker `--cap-drop ALL`, resource limits, `network`) |
| `ctx.store` / `model` / `events` / `agent(s)` / `session` | stdio JSON-RPC back to the runner (`src/plugins/protocol.ts`): credentials and the database never enter the sandbox |
| state | module-level variables last one run; anything longer-lived goes in `ctx.store` |
| needs | `node` ≥ 22.18 in the sandbox image (the default `node:22-alpine` has it; an e2b template or BYOC machine must provide it). A missing or old node fails the run with a message saying so |
| providers | docker, e2b, byoc (the worker runs the host on your machine; needs a worker that knows `spawn`), and `local` — which does not isolate, so plugin code runs as the runner's user: development only |

Network egress from the sandbox is the environment's `network` (`none` by default, `bridge` for
internet), and that is the whole egress policy for plugins: `web-fetch`, `webhook` and `web-search`
need `bridge`. `PLUGIN_FETCH_ALLOW` / `principals.fetch_allow` no longer apply to plugins; they still
gate the runner's own calls to MCP servers.

```bash
pma envs create web --provider docker --image node:22-alpine --network bridge
pma agents create researcher qoder/kmodel --packages /app/plugins/web-search,/app/plugins/goal,/app/plugins/safety-net
```

What a plugin can do to the *run* is still bounded by the typed hook results (`block`, `cancel`,
`summary`, …) and the `ctx` calls, each scoped by the runner to this session and its owner. A hostile
plugin can damage its own sandbox and lie in its hook results; it cannot read the runner's env, the
database, or another session.

Hooks and tools are wired into the pi-agent-core loop in `src/harness/run-turn.ts`:
`tool_call` → `beforeToolCall`, `tool_result` → `afterToolCall`, `context` → per-turn system prompt.

## Sample plugins (`plugins/`)

| package | provides |
|---|---|
| `goal` | `set_goal` / `goal_progress` tools, workspace-scoped store, `context` hook that keeps the goal in every request |
| `fork` | `fork` tool: delegate a standalone brief to a sub-agent (`ctx.agent.run`), optionally read-only |
| `safety-net` | `tool_call` hook blocking `rm -rf /`, force push, hard reset, `DROP TABLE`, disk wipes |
| `web-fetch` | `web_fetch` tool over `ctx.fetch` plus a `web-research` skill |
| `team` | agent teams: roles (`explorer`, `planner`, `worker`, `reviewer`, custom via `/team set`), tools `spawn_agent` / `wait_agents` / `message_agent` / `list_agents` / `agent_patch`; children run in parallel on forked workspaces and talk back with `report_to_parent` |
| `workflow` | `run_workflow` tool: a deterministic JS script with `agent()`, `parallel()`, `pipeline()`, `phase()`, `log()`, `args` (the pi-subagents / Claude Code `Workflow` shape) over child sessions; `Date.now` / `Math.random` throw. **See [docs/WORKFLOWS.md](./WORKFLOWS.md).** |
| `outcome` | Managed-Agents-style outcomes: `/outcome <goal> \| rubric: … \| max: N`; at `session_end` a read-only sub-agent gathers evidence, the model judges it, and `needs_revision` feedback is sent back as a new turn until satisfied or the cap. Each verdict is also a **structured note** (`ctx.session.note(text, data)`), which is how the Claude Managed Agents surface projects `span.outcome_evaluation_*` and fills `session.outcome_evaluations` without the plugin knowing that dialect exists (`COMPAT_OUTCOME_PACKAGE`; DESIGN §21.3) |
| `webhook` | `/webhook set <url> [secret]`; POSTs `session.started` / `session.ended` / `session.error` through `ctx.fetch` with an HMAC-SHA256 `x-pma-signature` |
| `compactor` | the reference **override-hook** plugin: a `before_compact` handler that reads `ctx.events`, writes a structured summary with `ctx.model`, and returns it as `summary` (skipping the built-in summarizer); the cut point stays the harness's |
| `_template` | annotated starter — copy the directory, rename it, edit `index.ts`. Shows a tool, a command, a middleware hook, an override hook, and the full `ctx` cheat-sheet |

These are exercised by `test/plugin-host.test.ts` (including a host started from a bundle inside a stand-in sandbox).

## pi compatibility (best effort)

A package with a `pi` manifest is loaded through `src/plugins/pi-compat.ts`, which maps
`registerTool` and `on(tool_call | tool_result | context | turn_* | session_start | session_shutdown |
session_before_compact)` onto the pma API and records everything else (`registerCommand`, shortcuts,
renderers, providers, `ctx.ui.*`, `ctx.cwd`) as an ignored no-op / rejecting stub. A pi compaction
extension's `{ compaction: CompactionResult }` maps to our `before_compact` `summary` override. Pure-tool
and pure-hook pi packages work; anything that needs the TUI, a local provider credential, or the local
filesystem does not — by design (see DESIGN.md §18.2 for the full support matrix and the rationale).

The earlier experiment that hosted pi-coding-agent's own `AgentSession` (full pi extension API,
extensions running unsandboxed in the runner) is kept behind `EXPERIMENTAL_PI_PACKAGES=1`; see
`docs/PI_EXTENSIONS.md`. It is not the supported path.

## What is a plugin vs core

Outcomes and webhooks are plugins (above): they only need hooks, `ctx.model`, `ctx.agent.run`, `ctx.fetch`
and `ctx.session.send`. Scheduled runs are not: plugins only live inside a run, so a cron trigger needs a
process that exists between runs. Today that is any external scheduler calling
`pma sessions create --agent … --env … --message …` (or the HTTP API); a `/v1/schedules` table plus a
runner tick is the ~100-line core addition if platform-managed schedules are ever wanted.

## Multi-agent model

Children are ordinary sessions (`parent_id` set) on a **fork** of the parent's workspace, run by any runner
slot, so they are parallel by construction and never write the same files. A child gets the builtin
`report_to_parent {kind: update | report | question}` tool: updates and reports are recorded as
`agent.thread_message_sent` (child) / visible through `ctx.agents.status` (parent); a `question` ends the
child's turn and the parent's `reply` arrives as the child's next user message (Managed-Agents thread
semantics, pi-subagents "intercom"). Nesting is allowed (a child can spawn children); depth is bounded only
by `MAX_TURNS` and runner concurrency, so keep fleets small or use `run_workflow` with `max_agents`.

## Upgrading from runner-hosted plugins

Move the package sources you intend to allow into `PLUGIN_ALLOW` before upgrading. Deploy the API and runner together with the schema migration that drops `environments.plugin_host`. Remove `plugin_host` from environment creation requests and update BYOC workers to the version with `spawn` support. A Docker environment using HTTP plugins needs outbound networking. `local` runs with the runner user's permissions and is for trusted development workloads.

## Multi-environment routing contract

One host runs in `main`; it receives hooks for every attached environment. Tool hooks carry
`invocation.executionEnv` and an optional runner-resolved `invocation.target` containing `env`,
`workspaceId`, and (when already leased) `sandboxId`. Only builtin bash/read/write/edit currently
declare target semantics; arbitrary plugin inputs are never interpreted as routing instructions.
The target is resolved before policy. Input rewrites cannot change its environment.
Capabilities are attached before `sandbox_acquired` and remain attached through capture/release
hooks; they are detached immediately before the host stops.
