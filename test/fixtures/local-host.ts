// A plugin host process on this machine, for tests that exercise the host itself (merge semantics,
// crashes, the bundled plugins) and do not need a sandbox around it. Production always starts the
// host inside the session's sandbox (PluginHost.start).
import path from "node:path";
import { PluginHost } from "../../src/plugins/client.ts";
import { spawnProcess } from "../../src/sandbox/exec.ts";
import type { PackageManifest } from "../../src/plugins/api.ts";

const HOST = path.resolve(import.meta.dirname, "../../src/plugins/host.ts");

export function startLocalHost(packages: PackageManifest[], agentId = "agent_t"): Promise<PluginHost> {
  const proc = spawnProcess(process.execPath, ["--no-warnings", HOST], { env: { PATH: process.env.PATH ?? "", PMA_PLUGIN_HOST: "1" } });
  return PluginHost.over(proc, packages, agentId);
}
