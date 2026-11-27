import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileMeta, listFiles } from "./engine/files.ts";
import { buildGraph } from "./engine/graph.ts";

/**
 * The per-spec cache: a spec whose inputs are unchanged since it last passed is not run again.
 *
 * A spec's inputs are every project file it imports, transitively (the import graph), the same for
 * each project-local test preload, and what every spec shares: Bun's version, the lockfile,
 * `bunfig.toml`, `package.json`, `tsconfig.json`, `done.toml`, and the environment.
 *
 * What it cannot see is a file a spec reads without importing it (a fixture opened with `fs`, a
 * directory it lists): change one and the spec is not rerun. That is why the cache is opt-in
 * (`[cache] specs = true`), never used in CI, and off for a run given its own arguments.
 */

export const SPEC_CACHE_FILE = "spec-cache.json";
const SPEC = /(?:\.|_)(?:test|spec)\.[cm]?[jt]sx?$/;
const SCRIPT = /\.[cm]?[jt]sx?$/;
const SHARED = ["bun.lock", "bunfig.toml", "package.json", "tsconfig.json", "done.toml"];
const VOLATILE_ENV = new Set(["_", "PWD", "OLDPWD", "SHLVL"]);

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

/** `bunfig.toml`'s `[test] preload` entries that are project files, as relative paths. */
export function localPreloads(root: string): string[] {
  const text = read(join(root, "bunfig.toml"));
  const preload = (Bun.TOML.parse(text) as { test?: { preload?: unknown } }).test?.preload;
  const entries = typeof preload === "string" ? [preload] : Array.isArray(preload) ? preload : [];
  return entries
    .filter((p): p is string => typeof p === "string" && p.startsWith("."))
    .map((p) => relative(root, join(root, p)));
}

/** Each spec's input hash. */
export function specHashes(root: string, env: Record<string, string | undefined>): Map<string, string> {
  const paths = listFiles(root).filter((p) => SCRIPT.test(p));
  const files = new Map(paths.map((p) => [p, fileMeta(root, p, read(join(root, p)))]));
  const graph = buildGraph(root, files);
  const shared = sha(
    [
      `bun=${Bun.version}`,
      ...SHARED.map((name) => `${name}=${sha(read(join(root, name)))}`),
      ...Object.keys(env)
        .filter((name) => !VOLATILE_ENV.has(name))
        .sort()
        .map((name) => `${name}=${env[name]}`),
    ].join("\n"),
  );
  const preloads = localPreloads(root).flatMap((p) => [...graph.closure(p)]);
  return new Map(
    paths
      .filter((p) => SPEC.test(p))
      .map((spec) => {
        const inputs = [...new Set([...graph.closure(spec), ...preloads])].sort();
        return [spec, sha([shared, ...inputs.map((p) => `${p}=${sha(files.get(p)?.content ?? "")}`)].join("\n"))];
      }),
  );
}

export interface SpecPlan {
  /** Specs to run: new, changed, or never passed. */
  stale: string[];
  /** Specs unchanged since they last passed. */
  fresh: string[];
  /** Record that the stale specs passed. */
  recordPass(): void;
}

export function planSpecs(root: string, outDir: string, env: Record<string, string | undefined>): SpecPlan {
  const path = join(root, outDir, SPEC_CACHE_FILE);
  const passed = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, string>) : {};
  const hashes = specHashes(root, env);
  const specs = [...hashes.keys()];
  const fresh = specs.filter((s) => passed[s] === hashes.get(s));
  return {
    stale: specs.filter((s) => passed[s] !== hashes.get(s)),
    fresh,
    recordPass() {
      mkdirSync(join(root, outDir), { recursive: true });
      writeFileSync(path, `${JSON.stringify(Object.fromEntries(hashes), null, 2)}\n`);
    },
  };
}
