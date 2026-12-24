import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { gitlessEnv, sha } from "../fingerprint.js";
import { exclusiveTemp } from "../tmp.js";
import { fileMeta, importsUnread, rememberedImports } from "./files.js";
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
 * file cannot supply fabricated imports. The cache file itself must be a regular file, opened
 * without following a symlink. The temp file is created exclusively, under a random name, and
 * every existing component of `out_dir` is checked before any directory is created, so a planted
 * link cannot redirect the write or create directories outside the project.
 */

export const GRAPH_CACHE_FILE = "import-graph.json";
const VERSION = 6;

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

/**
 * Every existing component of `outDir` is a real directory inside the project. A missing tail is
 * fine: nothing is created until this returns true. Symlinks and `..` are refused so a nested
 * `out_dir` cannot land outside the root.
 */
function cacheDirReady(root: string, outDir: string): boolean {
  if (outDir === "" || isAbsolute(outDir)) return false;
  const parts = outDir.split(/[/\\]/).filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.includes("..")) return false;
  try {
    const base = realpathSync(root);
    let current = root;
    for (const part of parts) {
      current = join(current, part);
      let st;
      try {
        st = lstatSync(current);
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
      }
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      const real = realpathSync(current);
      if (real !== base && !real.startsWith(`${base}${sep}`)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Read a regular file without following a symlink at the cache path. */
function readRegularFile(path: string): string | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function readCache(root: string, outDir: string): Cache | undefined {
  // A cache the repository controls can hide a cycle: trust it only where a write would be allowed.
  if (!cacheWriteAllowed(root, outDir) || !cacheDirReady(root, outDir)) return undefined;
  const text = readRegularFile(cachePath(root, outDir));
  return text === undefined ? undefined : parseCache(text);
}

function gitResult(root: string, args: string[]): { code: number | null; stdout: string; stderr: string } {
  try {
    const ran = Bun.spawnSync(["git", ...args], {
      cwd: root,
      env: { ...gitlessEnv(), LC_ALL: "C", LANG: "C" },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: ran.exitCode, stdout: ran.stdout.toString().trim(), stderr: ran.stderr.toString() };
  } catch {
    // git missing from PATH throws rather than returning a failed probe.
    return { code: null, stdout: "", stderr: "" };
  }
}

/**
 * Whether writing the cache would leave an untracked file git does not ignore. Outside a git
 * repository there is no working tree to dirty. A Git failure is not treated as "not a repository":
 * a nested project has no `.git` of its own, and a failed probe must not trust a tracked cache.
 */
export function cacheWriteAllowed(root: string, outDir: string): boolean {
  const probe = gitResult(root, ["rev-parse", "--is-inside-work-tree"]);
  if (probe.code !== 0) return probe.code !== null && /not a git repository/i.test(probe.stderr);
  if (probe.stdout !== "true") return false;
  const rel = relative(root, cachePath(root, outDir));
  return gitResult(root, ["check-ignore", "-q", "--", rel === "" ? GRAPH_CACHE_FILE : rel]).code === 0;
}

function writeCache(root: string, outDir: string, cache: Cache): void {
  if (!cacheWriteAllowed(root, outDir) || !cacheDirReady(root, outDir)) return;
  const dest = cachePath(root, outDir);
  let tmp: string | undefined;
  let fd: number | undefined;
  try {
    mkdirSync(join(root, outDir), { recursive: true });
    if (!cacheDirReady(root, outDir)) return;
    const made = exclusiveTemp(join(root, outDir), `${GRAPH_CACHE_FILE}.`);
    tmp = made.path;
    fd = made.fd;
    writeFileSync(fd, `${JSON.stringify(cache)}\n`);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, dest);
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Closing a failed write must not escape this best-effort path.
      }
    }
    if (tmp !== undefined) rmSync(tmp, { force: true });
    // The cache is an optimisation: a run that cannot write it still checks the tree.
  }
}

export interface GraphCache {
  /** A file with cached imports when its content hash still matches. */
  file(relativePath: string, content: string): FileMeta;
  /** The graph over `files`, resolved fresh: edges are never read back from the cache. */
  graph(files: ReadonlyMap<string, FileMeta>): ImportGraph;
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
    graph(files) {
      graphCacheStats.resolved += files.size;
      return graphFromResolved(resolveImports(root, files));
    },
    save(files) {
      const next: Record<string, CachedFile> = { ...(previous?.files ?? {}) };
      for (const file of files.values()) {
        const imports = rememberedImports(file);
        // Kept as no imports, a failed scan would pass for a file without any on the next run.
        if (imports === undefined || importsUnread(file)) continue;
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
