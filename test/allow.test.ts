import { describe, it, expect } from "vitest";

process.env.PLUGIN_ALLOW = "/app/plugins/"; // an operator who only wants bundled plugins installed

describe("plugin package allowlist", () => {
  it("accepts what PLUGIN_ALLOW names and reports the rest", async () => {
    const mod = await import("../src/plugins/allow.ts");
    expect(mod.isPackageAllowed("/app/plugins/memory")).toBe(true);
    expect(mod.isPackageAllowed("npm:user-brain")).toBe(false);
    expect(mod.disallowed(["/app/plugins/team", "npm:user-brain"])).toEqual(["npm:user-brain"]);
  });
});
