import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";

import { gitIn, sha } from "../fingerprint.js";
import { exclusiveTemp } from "../tmp.js";
import { fileMeta, rememberedImports } from "./files.js";
import { graphFromResolved, type ImportGraph, resolveImports } from "./graph.js";
import { type FileMeta, SCRIPT_EXTENSIONS } from "./rule.js";

/**
 * Parsed imports, reused across runs.
 *
 * Each file's imports are keyed on its content hash and Bun's version: a scanner change between
 * versions must not reuse yesterday's parse. Resolved edges are built fresh every run. What an
 * import lands on depends on tsconfig `extends` chains, gitignored files, package manifests,
 * workspace links, and `--conditions`, and a missed input would hide a cycle. Re-resolving is
 * cheap next to parsing, so the cache never stores edges.
 *
 * The cache lives under the run's `out_dir` (`.am-i-done` by default). It is written only when
 * that path is gitignored, or the tree is not a git repository, so a run never dirties the
 * working tree. A cache is read only from a location the run is allowed to write, so a checked-in
 * file cannot supply fabricated imports. The temp file is created exclusively, under a random
 * name, and a symlinked `out_dir` is refused, so a planted link cannot redirect the write.
 */

export const GRAPH_CACHE_FILE = "import-graph.json";
const VERSION = 4;

/** How the last load used the cache. Tests read this to see that a second run did not re-parse. */
export const graphCacheStats = { parsed: 0, reusedImports: 0, resolved: 0 };

export function resetGraphCacheStats(): void {
  graphCacheStats.parsed = 0;
  graphCacheStats.reusedImports = 0;
  graphCacheStats.resolved = 0;
}

interface CachedFile {
  hash: string;
  imports: string[];
}

interface Cache {
  version: number;
  bun: string;
  files: Record<string, CachedFile>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function parseCache(text: string): Cache | undefined {
  try {
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw) || raw["version"] !== VERSION || typeof raw["bun"] !== "string") return undefined;
    if (!isRecord(raw["files"])) return undefined;
    const files: Record<string, CachedFile> = {};
    for (const [path, entry] of Object.entries(raw["files"])) {
      if (!isRecord(entry) || typeof entry["hash"] !== "string" || !isStringArray(entry["imports"])) return undefined;
      files[path] = { hash: entry["hash"], imports: entry["imports"] };
    }
    return { version: VERSION, bun: raw["bun"], files };
  } catch {
    return undefined;
  }
}

const cachePath = (root: string, outDir: string): string => join(root, outDir, GRAPH_CACHE_FILE);

/** A real directory inside the project, not a symlink to somewhere else. */
function safeCacheDir(root: string, outDir: string): boolean {
  const dir = join(root, outDir);
  if (!existsSync(dir)) return true;
  try {
    if (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) return false;
    const real = realpathSync(dir);
    const base = realpathSync(root);
    return real === base || real.startsWith(`${base}${sep}`);
  } catch {
    return false;
  }
}

function readCache(root: string, outDir: string): Cache | undefined {
  // A cache the repository controls can hide a cycle: trust it only where a write would be allowed.
  if (!cacheWriteAllowed(root, outDir) || !safeCacheDir(root, outDir)) return undefined;
  const path = cachePath(root, outDir);
  if (!existsSync(path)) return undefined;
  try {
    return parseCache(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Whether writing the cache would leave an untracked file git does not ignore. Outside a git
 * repository there is no working tree to dirty.
 */
export function cacheWriteAllowed(root: string, outDir: string): boolean {
  const git = gitIn(root);
  const inside = git.run(["rev-parse", "--is-inside-work-tree"]);
  // A failed rev-parse is "not a repo" only when there is no .git; otherwise do not write.
  if (inside !== "true") return inside === undefined && !existsSync(join(root, ".git"));
  const rel = relative(root, cachePath(root, outDir));
  return git.run(["check-ignore", "-q", "--", rel === "" ? GRAPH_CACHE_FILE : rel]) !== undefined;
}

function writeCache(root: string, outDir: string, cache: Cache): void {
  if (!cacheWriteAllowed(root, outDir)) return;
  const dest = cachePath(root, outDir);
  let tmp: string | undefined;
  let fd: number | undefined;
  try {
    mkdirSync(join(root, outDir), { recursive: true });
    if (!safeCacheDir(root, outDir)) return;
    const made = exclusiveTemp(join(root, outDir), `${GRAPH_CACHE_FILE}.`);
    tmp = made.path;
    fd = made.fd;
    writeFileSync(fd, `${JSON.stringify(cache)}\n`);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, dest);
  } catch {
    if (fd !== undefined) closeSync(fd);
    if (tmp !== undefined) rmSync(tmp, { force: true });
    // The cache is an optimisation: a run that cannot write it still checks the tree.
  }
}

export interface GraphCache {
  /** A file with cached imports when its content hash still matches. */
  file(relativePath: string, content: string): FileMeta;
  /** The graph over `files`, resolved fresh: edges are never read back from the cache. */
  graph(files: ReadonlyMap<string, FileMeta>, known?: ReadonlySet<string>): ImportGraph;
  /** Write parsed imports for the next run. */
  save(files: ReadonlyMap<string, FileMeta>): void;
}

/** Open the cache for this tree. A missing, unreadable, or other-Bun cache is a cold start. */
export function openGraphCache(root: string, outDir: string, listed: readonly string[]): GraphCache {
  const loaded = readCache(root, outDir);
  // Imports come from Bun's scanner: a cache written by another Bun is not trusted at all.
  const previous = loaded !== undefined && loaded.bun === Bun.version ? loaded : undefined;

  return {
    file(relativePath, content) {
      const hash = sha(content);
      const hit = previous?.files[relativePath];
      if (hit !== undefined && hit.hash === hash) {
        graphCacheStats.reusedImports++;
        return fileMeta(root, relativePath, content, hit.imports);
      }
      if (SCRIPT_EXTENSIONS.has(relativePath.split(".").pop() ?? "")) graphCacheStats.parsed++;
      return fileMeta(root, relativePath, content);
    },
    graph(files, known = new Set(files.keys())) {
      graphCacheStats.resolved += files.size;
      return graphFromResolved(resolveImports(root, files, known));
    },
    save(files) {
      const next: Record<string, CachedFile> = { ...(previous?.files ?? {}) };
      for (const file of files.values()) {
        const imports = rememberedImports(file);
        if (imports === undefined) continue;
        next[file.relativePath] = { hash: sha(file.content), imports: [...imports] };
      }
      const listedSet = new Set(listed);
      for (const path of Object.keys(next)) if (!listedSet.has(path)) delete next[path];
      writeCache(root, outDir, { version: VERSION, bun: Bun.version, files: next });
    },
  };
}

/** Temp siblings left by a crashed write; tests assert none remain. */
export const cacheTempFiles = (root: string, outDir: string): string[] => {
  const dir = join(root, outDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.startsWith(`${GRAPH_CACHE_FILE}.`) && name.endsWith(".tmp"));
};
