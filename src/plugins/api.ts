/**
 * pma plugin API — the surface third-party code programs against.
 *
 * Design rule: plugin code never runs on the runner. Hooks, tools and commands all execute in a host
 * process inside the session's own sandbox, so the sandbox is the security boundary: there a plugin
 * may use Node's fs / child_process / net like any other program in it. What lives outside the
 * sandbox (the store, the model, the event log, sub-agents, the session) is reached through `ctx`,
 * whose calls go back to the runner and are scoped to this session.
 *
 * Packages: package.json with a `pma` field
 *   { "pma": { "plugins": ["./index.ts"], "skills": ["./skills"], "prompts": ["./prompts"] } }
 * A pi package (`pi` field) is loaded through the compat adapter with a reduced API.
 */
import type { TSchema, Static } from "typebox";

// ---------- what a plugin can register ----------
export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export interface ToolSpec<TParams extends TSchema = TSchema> {
  name: string;
  description: string;
  parameters: TParams;
  execute(input: Static<TParams>, ctx: PluginContext): Promise<ToolResult | string>;
}

// ---------- hook events (modelled on pi's extension events; every one is optional) ----------
/** A user message is about to enter the session (trigger, steering, or sub-agent brief). Rewrite or swallow it. */
export interface InputEvent { type: "input"; text: string; source: "user" | "steer" | "subagent" }
export interface InputResult { text?: string; /** drop the message: nothing is sent to the model */ cancel?: boolean }
/** Once per run, before the first model request. */
export interface BeforeAgentStartEvent { type: "before_agent_start"; systemPrompt: string; messageCount: number; trigger: string }
export interface BeforeAgentStartResult { systemPrompt?: string; appendSystemPrompt?: string; /** extra user message placed right before the trigger */ injectMessage?: string }
/** Before every model request; may add text to the system prompt for this request only. */
export interface ContextEvent { type: "context"; systemPrompt: string; messageCount: number; contextTokens: number; contextWindow: number }
export interface ContextResult { appendSystemPrompt?: string }
export interface ModelRequestStartEvent { type: "model_request_start"; model: string; messageCount: number; contextTokens: number }
export interface ModelRequestEndEvent { type: "model_request_end"; model: string; stopReason: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number }; contextTokens: number; contextWindow: number }
/** The assistant produced a message (text + tool calls it wants to make). Read-only. */
export interface MessageEndEvent { type: "message_end"; text: string; thinking?: string; toolCalls: { id: string; name: string; input: unknown }[]; stopReason: string }
/** Runner-resolved operation target; absent for tools with no declared environment semantics. */
export interface ToolTarget { env: string; workspaceId: string; sandboxId?: string }
export interface ToolInvocation { executionEnv: string; target?: ToolTarget }
export interface ToolCallEvent { type: "tool_call"; toolName: string; input: unknown; toolCallId: string; invocation?: ToolInvocation }
export interface ToolCallResult { block?: boolean; reason?: string; /** replace the arguments the tool runs with */ input?: unknown }
/**
 * A tool-result content block, aligned with what the model exchanges: text, or an inline image
 * (base64). tool_result is a middleware hook — handlers see the content as rewritten by earlier ones
 * and may rewrite it again, so a plugin can redact, annotate, or transform a structured result
 * (multiple blocks, an image) rather than a flattened string. Text round-trips fully, including into
 * the persisted event log; an inline image reaches the model but is not persisted in the log (the
 * event `ContentBlock` has no inline-image form) — upload it via the Files API if it must persist.
 */
export type ToolResultContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export interface ToolResultEvent { type: "tool_result"; toolName: string; input: unknown; toolCallId: string; content: ToolResultContent[]; isError: boolean; invocation?: ToolInvocation }
export interface ToolResultResult { content?: ToolResultContent[]; isError?: boolean }
export interface TurnEvent { type: "turn_start" | "turn_end"; turn: number; /** turn_end only */ toolCalls?: number }
export interface TurnEndResult { /** stop the run after this turn */ stop?: boolean; reason?: string }
export interface SessionEvent { type: "session_start" | "session_end"; sessionId: string; stopReason?: string; turns?: number }
export interface BeforeCompactEvent { type: "before_compact"; contextTokens: number; contextWindow: number; messageCount: number }
/**
 * before_compact is an *override* hook (see host.ts OVERRIDE_FIELDS): a plugin may take over the
 * compaction strategy instead of only observing it. Because our history is an event log, the cut
 * point stays ours (it must keep tool_call/tool_result pairs intact), but a plugin owns the two
 * parts that carry meaning in an event-sourced model:
 *   - `summary`: the summary text itself (computed however the plugin likes — ctx.model.complete
 *     over ctx.events.get, a structured format, a different model). Skips the built-in summarizer.
 *   - `keepRecentTokens`: how much recent context to keep before the cut.
 * `instructions` is the lighter case: keep the built-in summarizer but steer its focus.
 * `summary` and `keepRecentTokens` are single-owner: the first plugin that sets each wins (a later
 * one is ignored with a warning), so two plugins can never silently fight over the strategy.
 */
export interface BeforeCompactResult { /** skip this compaction */ cancel?: boolean; /** extra focus for the built-in summarizer */ instructions?: string; /** replace the summary entirely (skips the built-in summarizer) */ summary?: string; /** override how much recent context to keep before the cut */ keepRecentTokens?: number }
export interface AfterCompactEvent { type: "after_compact"; summary: string; tokensBefore: number; tokensAfter: number }
export interface SandboxEvent { type: "sandbox_acquired" | "sandbox_released"; sandboxId: string; provider: string; env: string; origin?: string }
export interface WorkspaceCapturedEvent { type: "workspace_captured"; env: string; workspaceId: string; refKind: string }
export interface ErrorEvent { type: "error"; errorType: string; message: string }

export type HookEvent =
  | InputEvent | BeforeAgentStartEvent | ContextEvent | ModelRequestStartEvent | ModelRequestEndEvent | MessageEndEvent
  | ToolCallEvent | ToolResultEvent | TurnEvent | SessionEvent | BeforeCompactEvent | AfterCompactEvent | SandboxEvent
  | WorkspaceCapturedEvent | ErrorEvent;
export type HookResultFor<E extends HookEvent> =
  E extends InputEvent ? InputResult
  : E extends BeforeAgentStartEvent ? BeforeAgentStartResult
  : E extends ContextEvent ? ContextResult
  : E extends ToolCallEvent ? ToolCallResult
  : E extends ToolResultEvent ? ToolResultResult
  : E extends TurnEvent ? TurnEndResult
  : E extends BeforeCompactEvent ? BeforeCompactResult
  : void;
export type HookName = HookEvent["type"];

/** `/name args` in a user message dispatches to a registered command instead of the model. */
export interface CommandSpec {
  name: string;
  description: string;
  /** Return text to show the user (persisted as plugin.message) and/or `send` a rewritten prompt to the model. */
  handler(args: string, ctx: PluginContext): Promise<{ reply?: string; send?: string } | string | void>;
}

// ---------- capabilities (all mediated by the runner) ----------
export interface SandboxCapability {
  /** Run a shell command in one of the session's sandboxes (`env` = attached environment key, default "main"). */
  exec(command: string, opts?: { cwd?: string; timeoutMs?: number; env?: string }): Promise<{ stdout: string; stderr: string; code: number }>;
  readFile(path: string, opts?: { env?: string }): Promise<string>;
  writeFile(path: string, content: string, opts?: { env?: string }): Promise<void>;
  /** Keys of the environments attached to this session ("main" first). */
  envs(): Promise<string[]>;
}
export interface StoreCapability {
  /** JSON document store, persisted in Postgres, scoped per agent (default), per workspace, or per principal (tenant-wide). */
  get<T = unknown>(key: string, scope?: "agent" | "workspace" | "principal"): Promise<T | null>;
  set(key: string, value: unknown, scope?: "agent" | "workspace" | "principal"): Promise<void>;
}
export interface EventsCapability {
  /** Read a slice of the durable event log (this session by default, or another session owned by the same principal). The agent-behavior read side of getSession/agentEvents. */
  get(opts?: { sessionId?: string; since?: number; limit?: number }): Promise<{ seq: number; type: string; payload: unknown }[]>;
}
export interface ModelCapability {
  /** One-shot completion with the session's model (no tools). */
  complete(prompt: string, opts?: { system?: string; maxTokens?: number }): Promise<string>;
}
export interface AgentCapability {
  /**
   * Run a sub-agent. Default: an inline loop in the same sandbox (own context, builtin tools) that
   * returns its final text. `isolated: true`: a real child session on a *fork* of the workspace with
   * its own sandbox, run by any runner; returns the child's report and, for git workspaces, the
   * patch it produced (the parent decides whether to apply it). The parent session records
   * session.thread_created / agent.thread_message_received.
   */
  run(task: string, opts?: { system?: string; maxTurns?: number; tools?: string[]; isolated?: boolean; env?: string }): Promise<string | { report: string; patch?: string; sessionId: string }>;
}
/** Multi-agent: child sessions as first-class handles (parallel, steerable, joinable). */
export interface ChildHandle { sessionId: string; name?: string; role?: string }
export interface ChildStatus { sessionId: string; status: "idle" | "running" | "terminated"; finished: boolean; stopReason?: string; lastReport?: string; updates: string[]; pendingQuestion?: { id: string; text: string } }
export interface SpawnOptions {
  /** system prompt for the child (else the parent's) */
  system?: string;
  /** model override "provider/id" */
  model?: string;
  /** builtin tool subset */
  tools?: string[];
  /** attached environment key whose workspace is forked (default main) */
  env?: string;
  /** share the parent's workspace instead of forking (no parallel writes: the sandbox lease is exclusive) */
  shareWorkspace?: boolean;
  /** free-form label; shows up in events and in `agents.list()` */
  name?: string;
  role?: string;
  maxTurns?: number;
}
export interface AgentsCapability {
  /** Start a child session (does not wait). */
  spawn(task: string, opts?: SpawnOptions): Promise<ChildHandle>;
  /** Wait until the child is idle/terminated (or a question is pending when `untilQuestion`); returns its status. */
  wait(child: ChildHandle | string, opts?: { timeoutMs?: number; untilQuestion?: boolean }): Promise<ChildStatus>;
  status(child: ChildHandle | string): Promise<ChildStatus>;
  /** Send a message to a running child (steer) or an idle one (starts its next turn). */
  steer(child: ChildHandle | string, text: string): Promise<void>;
  /** Answer a child's pending question. */
  reply(child: ChildHandle | string, questionId: string, text: string): Promise<void>;
  stop(child: ChildHandle | string): Promise<void>;
  /** Children of this session with their status. */
  list(): Promise<ChildStatus[]>;
  /** The git patch a finished child produced on its forked workspace, if any. */
  patch(child: ChildHandle | string): Promise<string | undefined>;
}

export interface FetchCapability {
  /** HTTP from inside the sandbox, on its network (the environment's `network`: "none" means no egress). 30s timeout, body capped at 200k chars. */
  (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; headers: Record<string, string>; body: string }>;
}

export interface SessionCapability {
  /**
   * Persist a plugin-authored note on the session (event plugin.message; shown to the user, not sent
   * to the model). `data` rides along as a machine-readable payload for surfaces that project notes.
   */
  note(text: string, data?: Record<string, unknown>): Promise<void>;
  /** Queue a user-role message for the model: steers the current run or starts the next one. */
  send(text: string): Promise<void>;
  /** Interrupt the current run. */
  interrupt(): Promise<void>;
  /** Switch the model for the rest of the run (takes effect on the next turn). `model` is "provider/id"; throws if unknown. Returns the resolved id. Compaction and the context-window budget follow the new model. */
  setModel(model: string): Promise<{ model: string }>;
  /** Restrict the tools exposed to the model for the rest of the run (next turn onward) to `names` (unknown names ignored). Returns the names actually active. Pass every tool name to re-enable all. */
  setActiveTools(names: string[]): Promise<{ active: string[] }>;
}

export interface PluginContext {
  sessionId: string;
  agentId: string;
  workspaceId: string;
  /** name of the plugin (its package source) — used to attribute notes */
  plugin: string;
  session: SessionCapability;
  sandbox: SandboxCapability;
  store: StoreCapability;
  events: EventsCapability;
  model: ModelCapability;
  agent: AgentCapability;
  agents: AgentsCapability;
  fetch: FetchCapability;
  log(...args: unknown[]): void;
}

export interface PluginAPI {
  registerTool<T extends TSchema>(tool: ToolSpec<T>): void;
  registerCommand(cmd: CommandSpec): void;
  on<E extends HookEvent>(event: E["type"], handler: (event: E, ctx: PluginContext) => Promise<HookResultFor<E> | undefined | void> | HookResultFor<E> | undefined | void): void;
}
export type PluginFactory = (api: PluginAPI) => void | Promise<void>;

// ---------- package manifest ----------
export interface PackageManifest {
  /** absolute install dir */
  dir: string;
  source: string;
  /** package.json name (used to attribute notes and warnings) */
  name?: string;
  kind: "pma" | "pi";
  plugins: string[];
  skills: string[];
  prompts: string[];
}
export interface Skill { name: string; description: string; body: string; source: string }
export interface PromptTemplate { name: string; description: string; body: string; source: string }
