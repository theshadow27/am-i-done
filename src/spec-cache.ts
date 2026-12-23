import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, relative } from "node:path";

import { listFiles } from "./engine/files.js";
import { openGraphCache } from "./engine/graph-cache.js";
import { SCRIPT_EXTENSIONS } from "./engine/rule.js";
import { dotenvLines, envLines, fileHash, sha } from "./fingerprint.js";

/**
 * The per-spec cache: a spec whose inputs are unchanged since it last passed is not run again.
 *
 * A spec's inputs are every project file it imports, transitively (the import graph; data such as
 * `./data.json` included), the same for each project-local test preload, and what every spec
 * shares: Bun's version, the lockfile, `bunfig.toml`, `package.json`, `tsconfig.json`, `done.toml`,
 * every root `.env*` file (Bun loads `.env.test` for tests), and the environment.
 *
 * What it cannot see is a file a spec reads without importing it (a fixture opened with `fs`, a
 * directory it lists): change one and the spec is not rerun. That is why the cache is opt-in
 * (`[cache] specs = true`), never used in CI, off for a run given its own arguments, and off when
 * `bunfig.toml` measures coverage, which a subset of the specs cannot meet.
 */

export const SPEC_CACHE_FILE = "spec-cache.json";
/** The file names `bun test` picks up. */
export const SPEC = /(?:\.|_)(?:test|spec)\.[cm]?[jt]sx?$/;
const SHARED = ["bun.lock", "bunfig.toml", "package.json", "tsconfig.json", "done.toml"];

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

export interface BunfigTest {
  preload?: unknown;
  coverage?: unknown;
  coverageThreshold?: unknown;
  root?: unknown;
  pathIgnorePatterns?: unknown;
}
/** `bunfig.toml`'s `[test]` table, `{}` without one. */
export const bunfigTest = (root: string): BunfigTest =>
  (Bun.TOML.parse(read(join(root, "bunfig.toml"))) as { test?: BunfigTest }).test ?? {};

/** `bunfig.toml` turns coverage on, so only a run of every spec gives a true figure. */
export const measuresCoverage = (root: string): boolean => {
  const test = bunfigTest(root);
  return test.coverage === true || test.coverageThreshold !== undefined;
};

/** `bunfig.toml`'s `[test] preload` entries that are project files, as relative paths. */
export function localPreloads(root: string): string[] {
  const preload = bunfigTest(root).preload;
  const entries = typeof preload === "string" ? [preload] : Array.isArray(preload) ? preload : [];
  return entries
    .filter((p): p is string => typeof p === "string" && p.startsWith("."))
    .map((p) => relative(root, join(root, p)));
}

/** Each spec's input hash. */
export function specHashes(
  root: string,
  env: Record<string, string | undefined>,
  outDir = ".am-i-done",
): Map<string, string> {
  const listed = listFiles(root);
  const paths = listed.filter((p) => SCRIPT_EXTENSIONS.has(extname(p).slice(1)));
  const cache = openGraphCache(root, outDir, listed);
  const files = new Map(paths.map((p) => [p, cache.file(p, read(join(root, p)))]));
  const known = new Set(listed);
  const graph = cache.graph(files, known);
  cache.save(files);
  const shared = sha(
    [
      `bun=${Bun.version}`,
      ...SHARED.map((name) => `${name}=${fileHash(join(root, name))}`),
      ...dotenvLines(root),
      ...envLines(env),
    ].join("\n"),
  );
  const preloads = localPreloads(root).flatMap((p) => [...graph.closure(p)]);
  const hashes = new Map<string, string>();
  const hashOf = (p: string): string => {
    const known = hashes.get(p);
    if (known !== undefined) return known;
    const hash = fileHash(join(root, p));
    hashes.set(p, hash);
    return hash;
  };
  return new Map(
    paths
      .filter((p) => SPEC.test(p))
      .map((spec) => {
        const inputs = [...new Set([...graph.closure(spec), ...preloads])].sort();
        return [spec, sha([shared, ...inputs.map((p) => `${p}=${hashOf(p)}`)].join("\n"))];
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

/** One test class's share of the suite: its specs, remembered in a file of their own. */
export interface SpecShare {
  name: string;
  specs: readonly string[];
}

export function planSpecs(
  root: string,
  outDir: string,
  env: Record<string, string | undefined>,
  share?: SpecShare,
): SpecPlan {
  const path = join(root, outDir, share === undefined ? SPEC_CACHE_FILE : `spec-cache-${share.name}.json`);
  const passed = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, string>) : {};
  const all = specHashes(root, env, outDir);
  const mine = new Set(share?.specs ?? all.keys());
  const hashes = new Map([...all].filter(([spec]) => mine.has(spec)));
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
