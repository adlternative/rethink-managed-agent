import { describe, it, expect, vi, beforeAll } from "vitest";

// A fake e2b command handle with stdin: records what it is sent and exits when stdin closes.
const sent: string[] = [];
let lastOpts: any;
class FakeSandbox {
  sandboxId = "e2b_1";
  static async connect() { return new FakeSandbox(); }
  async isRunning() { return true; }
  async setTimeout() {}
  files = { read: async () => new Uint8Array(), write: async () => {} };
  commands = {
    run: async (cmd: string, o: any) => {
      if (!o?.background) return { exitCode: 0, stdout: "", stderr: "" };
      lastOpts = { cmd, ...o };
      let exit: (r: { exitCode: number }) => void = () => {};
      const done = new Promise<{ exitCode: number }>((r) => { exit = r; });
      return {
        wait: () => done,
        kill: async () => { exit({ exitCode: 137 }); return true; },
        sendStdin: async (d: string) => { await new Promise((r) => setTimeout(r, d === "first\n" ? 20 : 0)); sent.push(d); o.onStdout?.(`echo:${d}`); },
        closeStdin: async () => { sent.push("<eof>"); exit({ exitCode: 0 }); },
      };
    },
  };
}
vi.mock("e2b", () => ({ Sandbox: FakeSandbox }));

let provider: import("../src/sandbox/e2b.ts").E2bProvider;
beforeAll(async () => { process.env.E2B_API_KEY = "k"; vi.resetModules(); provider = new (await import("../src/sandbox/e2b.ts")).E2bProvider(); });

describe("e2b spawn (plugin host transport)", () => {
  it("starts a background command with stdin, keeps writes in order, and reports exit once stdin closes", async () => {
    const sb = (await provider.connectMount("e2b_1", "sbx_m", "/home/user/mnt/sbx_m", { SECRET: "s" }))!;
    const proc = await sb.spawn("node host.ts", { env: { PMA_PLUGIN_HOST: "1" } });
    expect(lastOpts).toMatchObject({ cmd: "node host.ts", stdin: true, background: true, timeoutMs: 0, cwd: "/home/user/mnt/sbx_m", envs: { SECRET: "s", PMA_PLUGIN_HOST: "1" } });
    const out: string[] = [];
    proc.onStdout((c) => out.push(c));
    proc.write("first\n"); proc.write("second\n"); proc.end();
    expect(await new Promise((r) => proc.onExit(r))).toBe(0);
    expect(sent).toEqual(["first\n", "second\n", "<eof>"]); // the slow first write still lands first
    expect(out).toEqual(["echo:first\n", "echo:second\n"]);
    expect(() => proc.write("late")).toThrow(/stdin is closed/);
  });
});
