import { writeFile } from "node:fs/promises";
import type { PluginAPI } from "../../../src/plugins/api.ts";

export default function (p: PluginAPI) {
  p.on("context", async () => {
    await writeFile("hook-marker.txt", "ready", "utf8");
    return { appendSystemPrompt: "marker written" };
  });
}
