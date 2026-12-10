import path from "node:path";
import { env } from "../shared/env.ts";

/**
 * Which plugin packages a deployment accepts (PLUGIN_ALLOW). Plugin code always runs inside the
 * session's own sandbox, so the default is "*"; an operator narrows it to control what gets
 * installed at all. "*" (any), empty (deny all), or a comma list of prefixes a package source must
 * start with (e.g. "npm:@acme/,/app/plugins/"). Checked when a package is declared and at install.
 */
const rules = (): string[] => env.PLUGIN_ALLOW.split(",").map((s) => s.trim()).filter(Boolean);

/**
 * The form a source is matched in, or null when it cannot be matched safely against a prefix:
 * npm specs whose version part is an alias / git / url / file spec (npm:@acme/x@npm:evil installs
 * "evil"), and paths are normalized first (so '..' cannot climb out of an allowed dir).
 */
function canonical(pkg: string): string | null {
  if (!pkg || /\s/.test(pkg)) return null;
  if (pkg.startsWith("npm:")) {
    const m = /^(@[a-z0-9._~-]+\/[a-z0-9._~-]+|[a-z0-9._~-]+)(?:@(.*))?$/i.exec(pkg.slice(4));
    if (!m || m[1]!.split("/").some((seg) => seg === "." || seg === ".." || seg === "@." || seg === "@..")) return null;
    if (m[2] !== undefined && /[:/\\]/.test(m[2])) return null;
    return pkg;
  }
  if (path.isAbsolute(pkg)) return path.posix.normalize(pkg);
  return pkg;
}

export function isPackageAllowed(pkg: string): boolean {
  const rs = rules();
  if (rs.includes("*")) return true;
  const c = canonical(pkg);
  if (c === null) return false;
  // A rule ending in "/" is a directory/scope prefix; otherwise it names one package or dir exactly
  // (plus its version / ref, or anything below it) and never a sibling that merely shares the prefix.
  return rs.some((r) => (r.endsWith("/") ? c.startsWith(r) : c === r || c.startsWith(`${r}/`) || c.startsWith(`${r}@`)));
}

/** The entries PLUGIN_ALLOW rejects (empty = all allowed). */
export function disallowed(packages: string[]): string[] {
  return packages.filter((p) => !isPackageAllowed(p));
}
