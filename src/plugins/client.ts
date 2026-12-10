/**
 * Runner side of the plugin host. Plugin code (hooks, tools, commands) never runs on the runner:
 * the host is a process *inside the session's sandbox*, started per run. This side uploads the
 * bundle, exposes the host's tools as pi-agent-core AgentTools, dispatches hooks to it, and serves
 * the capability calls that must stay on the runner (store, model, events, sub-agents, session).
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { TSchema } from "typebox";
import type { HookEvent, HookResultFor, PackageManifest } from "./api.ts";
import type { Sandbox, SandboxProcess } from "../shared/types.ts";
import { bundleDir, SANDBOX_HOST_DIR, type HostBundle } from "./bundle.ts";
import { Rpc, type RunnerMethods, type SessionInfo } from "./protocol.ts";

export interface Capabilities {
  sandboxExec(command: string, opts: { cwd?: string; timeoutMs?: number; env?: string }): Promise<{ stdout: string; stderr: string; code: number }>;
  sandboxRead(p: string, env?: string): Promise<string>;
  sandboxWrite(p: string, content: string, env?: string): Promise<void>;
  sandboxEnvs(): string[];
  storeGet(key: string, scope: "agent" | "workspace" | "principal"): Promise<unknown>;
  storeSet(key: string, scope: "agent" | "workspace" | "principal", value: unknown): Promise<void>;
  eventsGet(opts: { sessionId?: string; since?: number; limit?: number }): Promise<{ seq: number; type: string; payload: unknown }[]>;
  modelComplete(prompt: string, opts: { system?: string; maxTokens?: number }): Promise<string>;
  agentRun(task: string, opts: { system?: string; maxTurns?: number; tools?: string[]; isolated?: boolean; env?: string }): Promise<string | { report: string; patch?: string; sessionId: string }>;
  log(args: unknown[]): void;
  agentsSpawn(task: string, opts: Record<string, unknown>): Promise<{ sessionId: string; name?: string; role?: string }>;
  agentsWait(child: string, opts: { timeoutMs?: number; untilQuestion?: boolean }): Promise<unknown>;
  agentsStatus(child: string): Promise<unknown>;
  agentsSteer(child: string, text: string): Promise<void>;
  agentsReply(child: string, questionId: string, text: string): Promise<void>;
  agentsStop(child: string): Promise<void>;
  agentsList(): Promise<unknown>;
  agentsPatch(child: string): Promise<string | null>;
  sessionNote(plugin: string, text: string, data?: Record<string, unknown>): Promise<void>;
  sessionSend(text: string): Promise<void>;
  sessionInterrupt(): Promise<void>;
  sessionSetModel(model: string): Promise<{ model: string }>;
  sessionSetActiveTools(names: string[]): Promise<{ active: string[] }>;
}
export interface LoadedCommand { name: string; description: string; source: string }

export interface LoadedTools { name: string; description: string; parameters: unknown; source: string }

const LOAD_TIMEOUT_MS = 60_000;

export class PluginHost {
  private proc: SandboxProcess;
  private rpc: Rpc;
  private sessions = new Map<string, Capabilities>();
  private exited: Promise<string>;
  /** Set once the host process has exited; every later call rejects with it. */
  public exitReason: string | null = null;
  public tools: LoadedTools[] = [];
  public commands: LoadedCommand[] = [];
  public hooks = new Set<string>();
  public warnings: string[] = [];

  private constructor(proc: SandboxProcess) {
    this.proc = proc;
    this.rpc = new Rpc(
      (line) => proc.write(line),
      (method, params) => this.serve(method as keyof RunnerMethods, params as never),
    );
    proc.onStdout((c) => this.rpc.feed(c));
    proc.onStderr((c) => process.stderr.write(`[plugin-host] ${c}`));
    this.exited = new Promise((resolve) => proc.onExit((code) => { const why = `plugin host exited (${code})`; this.exitReason = why; this.rpc.abortAll(why); resolve(why); }));
  }

  /** Serve a host over an already running host process (`node src/plugins/host.ts`) and load `packages` into it. */
  static async over(proc: SandboxProcess, packages: PackageManifest[], agentId: string): Promise<PluginHost> {
    const host = new PluginHost(proc);
    const loaded = await Promise.race([
      host.rpc.call<{ tools: LoadedTools[]; commands?: LoadedCommand[]; hooks: string[]; warnings: string[] }>("load", { packages }),
      host.exited.then((why) => { throw new Error(`${why} while loading packages for ${agentId}`); }),
      // e.g. a BYOC worker too old to know how to spawn a process: fail the run, do not hang it
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`plugin host did not start within ${LOAD_TIMEOUT_MS}ms for ${agentId}`)), LOAD_TIMEOUT_MS).unref()),
    ]);
    host.tools = loaded.tools;
    host.commands = loaded.commands ?? [];
    host.hooks = new Set(loaded.hooks);
    host.warnings = loaded.warnings;
    return host;
  }

  /**
   * Start a host inside a sandbox: upload the bundle (host sources + typebox + packages) unless it
   * is already unpacked there, under /tmp (outside the workspace, so captures never include it), and
   * run it with the sandbox's own node. The sandbox is the boundary: plugins use fs and the network
   * directly, subject to the environment's `network`.
   */
  static async start(sandbox: Sandbox, bundle: HostBundle, opts: { agentId: string }): Promise<PluginHost> {
    if (!sandbox.spawn) throw new Error(`sandbox provider ${sandbox.provider} cannot host plugins (no spawn support)`);
    const sh = async (cmd: string): Promise<{ code: number; out: string }> => {
      let out = ""; let code = -1;
      for await (const c of sandbox.exec(cmd, { timeoutMs: 60_000 })) { if (c.type === "exit") code = c.code ?? -1; else out += c.data; }
      return { code, out: out.trim() };
    };
    // One dir per bundle (its manifests point there); an already-unpacked bundle is reused as is,
    // since a running host may be using it. Temp names are unique so concurrent starts do not collide.
    const hostDir = bundleDir(bundle.key);
    // host.ts and plugin .ts files run under Node's native type stripping (22.18+).
    const probe = await sh(`command -v node >/dev/null || { echo "node is not installed in the sandbox image" >&2; exit 127; }; node -e 'const [a,b]=process.versions.node.split(".").map(Number); if (a<22||(a===22&&b<18)) { console.error("node "+process.versions.node+" in the sandbox is too old: plugins need >= 22.18"); process.exit(126) }' || exit $?; test -f ${hostDir}/src/plugins/host.ts && echo present || echo missing`);
    if (probe.code !== 0) throw new Error(`plugin host bundle setup failed in sandbox: ${probe.out}`);
    if (!probe.out.endsWith("present")) {
      const nonce = Math.random().toString(36).slice(2, 10);
      const tgz = `${hostDir}.${nonce}.tgz`;
      // The bundle lives outside the workspace, where writeFile (workspace-confined by design) cannot
      // reach: stream it through a process's stdin instead.
      await new Promise<void>((resolve, reject) => {
        sandbox.spawn!(`mkdir -p ${SANDBOX_HOST_DIR} && base64 -d > ${tgz}`).then((up) => {
          let err = "";
          up.onStderr((c) => { err += c; });
          up.onExit((code) => (code === 0 ? resolve() : reject(new Error(`bundle upload failed (${code}): ${err.trim()}`))));
          try {
            const b64 = Buffer.from(bundle.tgz).toString("base64");
            for (let i = 0; i < b64.length; i += 65536) up.write(b64.slice(i, i + 65536) + "\n");
            up.end();
          } catch (e) { reject(e); }
        }, reject);
      });
      const unpack = await sh(`rm -rf ${hostDir}.${nonce} && mkdir -p ${hostDir}.${nonce} && tar xzf ${tgz} -C ${hostDir}.${nonce} && rm -f ${tgz} && { mv ${hostDir}.${nonce} ${hostDir} 2>/dev/null || rm -rf ${hostDir}.${nonce}; }`);
      if (unpack.code !== 0) throw new Error(`plugin host bundle setup failed in sandbox: ${unpack.out}`);
    }
    const proc = await sandbox.spawn(`exec node --no-warnings ${hostDir}/src/plugins/host.ts`, { env: { PMA_PLUGIN_HOST: "1" } });
    return PluginHost.over(proc, bundle.manifests, opts.agentId);
  }

  /** Register the capabilities backing one session's calls; returns an unregister. */
  attach(session: SessionInfo, caps: Capabilities): () => void {
    this.sessions.set(session.sessionId, caps);
    return () => { this.sessions.delete(session.sessionId); };
  }

  private async serve<M extends keyof RunnerMethods>(method: M, params: RunnerMethods[M]["params"]): Promise<unknown> {
    const caps = this.sessions.get(params.session.sessionId);
    if (!caps) throw new Error(`no active session ${params.session.sessionId} for capability ${method}`);
    switch (method) {
      case "sandbox.exec": { const p = params as RunnerMethods["sandbox.exec"]["params"]; return caps.sandboxExec(p.command, { cwd: p.cwd, timeoutMs: p.timeoutMs, env: p.env }); }
      case "sandbox.readFile": { const p = params as RunnerMethods["sandbox.readFile"]["params"]; return caps.sandboxRead(p.path, p.env); }
      case "sandbox.writeFile": { const p = params as RunnerMethods["sandbox.writeFile"]["params"]; await caps.sandboxWrite(p.path, p.content, p.env); return null; }
      case "sandbox.envs": return caps.sandboxEnvs();
      case "events.get": { const p = params as RunnerMethods["events.get"]["params"]; return caps.eventsGet({ sessionId: p.sessionId, since: p.since, limit: p.limit }); }
      case "store.get": { const p = params as RunnerMethods["store.get"]["params"]; return caps.storeGet(p.key, p.scope); }
      case "store.set": { const p = params as RunnerMethods["store.set"]["params"]; await caps.storeSet(p.key, p.scope, p.value); return null; }
      case "model.complete": { const p = params as RunnerMethods["model.complete"]["params"]; return caps.modelComplete(p.prompt, { system: p.system, maxTokens: p.maxTokens }); }
      case "agent.run": { const p = params as RunnerMethods["agent.run"]["params"]; return caps.agentRun(p.task, { system: p.system, maxTurns: p.maxTurns, tools: p.tools, isolated: p.isolated, env: p.env }); }
      case "log": caps.log((params as RunnerMethods["log"]["params"]).args); return null;
      case "agents.spawn": { const p = params as RunnerMethods["agents.spawn"]["params"]; return caps.agentsSpawn(p.task, p.opts ?? {}); }
      case "agents.wait": { const p = params as RunnerMethods["agents.wait"]["params"]; return caps.agentsWait(p.child, { timeoutMs: p.timeoutMs, untilQuestion: p.untilQuestion }); }
      case "agents.status": return caps.agentsStatus((params as RunnerMethods["agents.status"]["params"]).child);
      case "agents.steer": { const p = params as RunnerMethods["agents.steer"]["params"]; await caps.agentsSteer(p.child, p.text); return null; }
      case "agents.reply": { const p = params as RunnerMethods["agents.reply"]["params"]; await caps.agentsReply(p.child, p.questionId, p.text); return null; }
      case "agents.stop": await caps.agentsStop((params as RunnerMethods["agents.stop"]["params"]).child); return null;
      case "agents.list": return caps.agentsList();
      case "agents.patch": return caps.agentsPatch((params as RunnerMethods["agents.patch"]["params"]).child);
      case "session.note": { const p = params as RunnerMethods["session.note"]["params"]; await caps.sessionNote(p.plugin, p.text, p.data); return null; }
      case "session.send": await caps.sessionSend((params as RunnerMethods["session.send"]["params"]).text); return null;
      case "session.interrupt": await caps.sessionInterrupt(); return null;
      case "session.setModel": return caps.sessionSetModel((params as RunnerMethods["session.setModel"]["params"]).model);
      case "session.setActiveTools": return caps.sessionSetActiveTools((params as RunnerMethods["session.setActiveTools"]["params"]).names);
      default: throw new Error(`unknown capability ${String(method)}`);
    }
  }

  /** pi-agent-core tools that execute inside the host. */
  agentTools(session: SessionInfo): AgentTool[] {
    return this.tools.map((t) => ({
      name: t.name,
      label: t.name,
      description: t.description,
      parameters: t.parameters as TSchema,
      executionMode: "sequential",
      execute: async (_id, params) => {
        const r = await this.rpc.call<{ content?: { type: "text"; text: string }[]; isError?: boolean } | null>("tool.execute", { session, name: t.name, input: params });
        const content = Array.isArray(r?.content) ? r.content : [];
        if (r?.isError) throw new Error(content.map((c) => c.text).join("") || "plugin tool failed");
        return { content, details: {} };
      },
    }));
  }

  /** Run a registered slash command; returns its reply and/or a prompt to send to the model. */
  runCommand(session: SessionInfo, name: string, args: string): Promise<{ reply?: string; send?: string }> {
    return this.rpc.call("command.run", { session, name, args });
  }

  async emit<E extends HookEvent>(session: SessionInfo, event: E): Promise<HookResultFor<E> | null> {
    if (!this.hooks.has(event.type)) return null;
    return this.rpc.call<HookResultFor<E> | null>("hook.emit", { session, event });
  }

  stop(): void {
    this.proc.kill();
  }
}
