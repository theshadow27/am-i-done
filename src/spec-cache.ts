import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

import { bunfigTest } from "./bunfig-test.js";
import { withParents } from "./cache.js";
import { discoverSpecs } from "./discover-specs.js";
import { listFiles } from "./engine/files.js";
import { openGraphCache } from "./engine/graph-cache.js";
import { SCRIPT_EXTENSIONS } from "./engine/rule.js";
import { dotenvLines, envLines, fileHash, gitIn, placeInRepository, sha } from "./fingerprint.js";
import { specInputs, withExtended } from "./spec-inputs.js";

/**
 * The per-spec cache: a spec whose inputs are unchanged since it last passed is not run again.
 *
 * A spec's inputs are every project file it imports, transitively (data such as `./data.json`
 * included), the same for each test preload, and what every spec shares: Bun's version, the
 * lockfile, `bunfig.toml`, `package.json`, `done.toml` and `tsconfig*.json` (with
 * what it extends), here and above the project in its repository, every root `.env*` file (Bun loads `.env.test` for tests), and the
 * environment. A spec that imports anything else but a builtin or an installed package has inputs
 * the cache does not see change, so it is run every time.
 *
 * What goes unnoticed is a file a spec loads by other means than an import or `require` of a
 * literal path: a fixture opened with `fs`, a script it spawns, a path worked out at run time. That
 * is why the cache is opt-in (`[cache] specs = true`), never used in CI, off for a run given its own
 * arguments, and off when `bunfig.toml` measures coverage, which a subset of the specs cannot meet.
 */

export const SPEC_CACHE_FILE = "spec-cache.json";
const SHARED = ["bun.lock", "bunfig.toml", "package.json", "done.toml"];

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

/** `bunfig.toml` turns coverage on, so only a run of every spec gives a true figure. */
export const measuresCoverage = (root: string): boolean => {
  const test = bunfigTest(root);
  return test.coverage === true || test.coverageThreshold !== undefined;
};

/** `bunfig.toml`'s `[test] preload` entries, as written. */
export function preloads(root: string): string[] {
  const preload = bunfigTest(root).preload;
  return [preload].flat().filter((p): p is string => typeof p === "string");
}

/**
 * What applies to every spec, by content: these files of the project, and of the directories above it
 * that its repository holds; each tsconfig of the project, since Bun goes by the nearest; and what a
 * tsconfig extends.
 */
function sharedFiles(root: string, listed: readonly string[]): string[] {
  const place = placeInRepository(gitIn(root));
  const directories = place === undefined ? [root] : withParents(place);
  const tsconfigs = [
    ...directories.flatMap((directory) => readdirSync(directory).map((name) => join(directory, name))),
    ...listed.map((path) => join(root, path)),
  ].filter((path) => /^tsconfig.*\.json$/.test(basename(path)));
  return [
    ...directories.flatMap((directory) => SHARED.map((name) => join(directory, name))),
    ...withExtended(tsconfigs),
  ].map((path) => `${path}=${fileHash(path)}`);
}

/**
 * Each spec's input hash. A spec has none, and is run every time, if a change to something it loads
 * could go unseen: git ignores the spec itself, or {@link specInputs} cannot vouch for an import.
 */
export const specHashes = (
  root: string,
  env: Record<string, string | undefined>,
  outDir = ".am-i-done",
): Map<string, string> => hashSpecs(root, env, outDir).hashes;

/** {@link specHashes}, and the test preload it cannot vouch for, if that is why there are none. */
function hashSpecs(
  root: string,
  env: Record<string, string | undefined>,
  outDir: string,
): { hashes: Map<string, string>; unseen?: string } {
  const listed = listFiles(root);
  const known = new Set(listed);
  const cache = openGraphCache(root, outDir, listed);
  const scripts = listed.filter((p) => SCRIPT_EXTENSIONS.has(extname(p).slice(1)));
  const files = new Map(scripts.map((p) => [p, cache.file(p, read(join(root, p)))]));
  const inputs = specInputs(root, files, known);
  const preloaded: string[] = [];
  for (const preload of preloads(root)) {
    const files = inputs.resolve([preload], root);
    const closure = files && inputs.closure(files);
    if (closure === undefined) return { hashes: new Map(), unseen: preload };
    preloaded.push(...closure);
  }
  const shared = [`bun=${Bun.version}`, ...sharedFiles(root, listed), ...dotenvLines(root), ...envLines(env)].join(
    "\n",
  );
  const contents = new Map<string, string>();
  const hashOf = (path: string): string => {
    const hash = contents.get(path) ?? fileHash(join(root, path));
    contents.set(path, hash);
    return hash;
  };
  const hashes = new Map<string, string>();
  for (const spec of discoverSpecs(root).filter((s) => files.has(s))) {
    const closure = inputs.closure([spec, ...preloaded]);
    if (closure !== undefined)
      hashes.set(spec, sha([shared, ...[...closure].sort().map((p) => `${p}=${hashOf(p)}`)].join("\n")));
  }
  cache.save(files);
  return { hashes };
}

export interface SpecPlan {
  /** Specs to run: new, changed, or never passed. */
  stale: string[];
  /** Specs unchanged since they last passed. */
  fresh: string[];
  /** A test preload that loads what the cache cannot see change, so that no spec is fresh. */
  unseen?: string;
  /** Record that the stale specs passed. */
  recordPass(): void;
}

/** One test class's share of the suite: its specs, remembered in a file of their own. */
export interface SpecShare {
  name: string;
  specs: readonly string[];
}

/** The hash each spec last passed with. A file that was cut short, or is something else, holds no passes. */
function readPasses(path: string): Record<string, unknown> {
  try {
    return { ...(JSON.parse(read(path)) as Record<string, unknown> | null) };
  } catch {
    return {};
  }
}

export function planSpecs(
  root: string,
  outDir: string,
  env: Record<string, string | undefined>,
  share?: SpecShare,
): SpecPlan {
  const path = join(root, outDir, share === undefined ? SPEC_CACHE_FILE : `spec-cache-${share.name}.json`);
  const passed = readPasses(path);
  const { hashes, ...unseen } = hashSpecs(root, env, outDir);
  const specs = share?.specs ?? discoverSpecs(root);
  const isFresh = (spec: string) => hashes.has(spec) && passed[spec] === hashes.get(spec);
  return {
    ...unseen,
    stale: specs.filter((s) => !isFresh(s)),
    fresh: specs.filter(isFresh),
    recordPass() {
      mkdirSync(join(root, outDir), { recursive: true });
      writeFileSync(
        path,
        `${JSON.stringify(Object.fromEntries(specs.flatMap((s) => (hashes.has(s) ? [[s, hashes.get(s)]] : []))), null, 2)}\n`,
      );
    },
  };
}
