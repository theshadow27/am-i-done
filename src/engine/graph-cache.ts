import {
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import { fileHash, gitIn, sha } from "../fingerprint.js";
import { fileMeta, rememberedImports } from "./files.js";
import { graphFromResolved, type ImportGraph, type ResolvedImport, resolveImports } from "./graph.js";
import { type FileMeta, SCRIPT_EXTENSIONS } from "./rule.js";

/**
 * Parsed imports and the resolved graph, reused across runs.
 *
 * Each file's imports are keyed on its content hash and Bun's version: a scanner change between
 * versions must not reuse yesterday's parse. Resolved edges also depend on the set of project
 * files (a new `index.ts` can make `./dir` resolve) and on every file that decides how a bare
 * specifier lands: `package.json`, every `tsconfig*.json` / `jsconfig*.json` (even when gitignored)
 * and every file they `extends`, workspace links in every `node_modules`, and the `--conditions`
 * flags Bun was started with. A mismatch drops the stale part, so a cycle cannot hide behind
 * yesterday's graph.
 *
 * The cache lives under the run's `out_dir` (`.am-i-done` by default). It is written only when
 * that path is gitignored, or the tree is not a git repository, so a run never dirties the
 * working tree. Writes go to a sibling temp file and rename, so a concurrent reader never sees
 * a half-written cache.
 */

export const GRAPH_CACHE_FILE = "import-graph.json";
const VERSION = 3;

/** How the last load used the cache. Tests read this to see that a second run did not re-parse. */
export const graphCacheStats = { parsed: 0, reusedImports: 0, reusedEdges: 0, resolved: 0 };

export function resetGraphCacheStats(): void {
  graphCacheStats.parsed = 0;
  graphCacheStats.reusedImports = 0;
  graphCacheStats.reusedEdges = 0;
  graphCacheStats.resolved = 0;
}

interface CachedFile {
  hash: string;
  imports: string[];
  edges?: ResolvedImport[];
}

interface Cache {
  version: number;
  bun: string;
  config: string;
  known: string;
  files: Record<string, CachedFile>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isResolved = (value: unknown): value is ResolvedImport[] =>
  Array.isArray(value) &&
  value.every((item) => isRecord(item) && typeof item["to"] === "string" && typeof item["specifier"] === "string");

function parseCache(text: string): Cache | undefined {
  try {
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw) || raw["version"] !== VERSION) return undefined;
    if (typeof raw["bun"] !== "string" || typeof raw["config"] !== "string" || typeof raw["known"] !== "string")
      return undefined;
    if (!isRecord(raw["files"])) return undefined;
    const files: Record<string, CachedFile> = {};
    for (const [path, entry] of Object.entries(raw["files"])) {
      if (!isRecord(entry) || typeof entry["hash"] !== "string" || !isStringArray(entry["imports"])) return undefined;
      const edges = entry["edges"];
      if (edges !== undefined && !isResolved(edges)) return undefined;
      files[path] =
        edges === undefined
          ? { hash: entry["hash"], imports: entry["imports"] }
          : { hash: entry["hash"], imports: entry["imports"], edges };
    }
    return { version: VERSION, bun: raw["bun"], config: raw["config"], known: raw["known"], files };
  } catch {
    return undefined;
  }
}

const CONFIG_NAME = /^(?:tsconfig|jsconfig).*\.json$/;

/** Strip JSONC comments and trailing commas so `extends` can be read from a tsconfig. */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  let inStr = false;
  while (i < text.length) {
    const c = text[i] as string;
    if (inStr) {
      out += c;
      if (c === "\\") {
        out += text[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

const extendsOf = (text: string): string[] => {
  try {
    const raw: unknown = JSON.parse(stripJsonc(text));
    if (!isRecord(raw)) return [];
    const value = raw["extends"];
    if (typeof value === "string") return [value];
    return isStringArray(value) ? value : [];
  } catch {
    return [];
  }
};

const SKIP_WALK = new Set([".git", "node_modules", "dist", "build", "coverage", ".next", ".am-i-done"]);

/** A regular file, following a symlink. Directories and unreadable paths are not hashed. */
function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The file an `extends` specifier names, if it is a regular file. A directory means its tsconfig. */
function resolveExtends(fromFile: string, spec: string, root: string): string | undefined {
  const candidates: string[] = [];
  const add = (base: string) => {
    candidates.push(base, `${base}.json`, join(base, "tsconfig.json"), join(base, "jsconfig.json"));
  };
  if (spec.startsWith(".") || spec.startsWith("/")) {
    add(spec.startsWith("/") ? spec : join(dirname(fromFile), spec));
  } else {
    try {
      add(Bun.resolveSync(spec, dirname(fromFile)));
    } catch {
      // A package config that is not installed cannot change resolution.
    }
    add(join(root, "node_modules", spec));
    if (!spec.endsWith(".json")) candidates.push(join(root, "node_modules", `${spec}.json`));
  }
  return candidates.find((path) => isRegularFile(path));
}

const configKey = (root: string, path: string): string =>
  path.startsWith(root) ? relative(root, path) || basename(path) : path;

/** Config files on disk, including ones git ignores. `listFiles` never sees those. */
function configsOnDisk(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, rel: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_WALK.has(entry.name)) continue;
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(join(dir, entry.name), child);
      else if (entry.isFile() && (entry.name === "package.json" || CONFIG_NAME.test(entry.name))) found.push(child);
    }
  };
  if (existsSync(root)) walk(root, "");
  return found;
}

/** Every config file resolution reads, including those reached through `extends`. */
export function resolutionFiles(listed: readonly string[], root: string): string[] {
  const found = new Set<string>();
  const queue: string[] = [];
  const enqueue = (path: string) => {
    if (found.has(path)) return;
    found.add(path);
    queue.push(path);
  };
  for (const path of [...listed, ...configsOnDisk(root)]) {
    const base = basename(path);
    if (base === "package.json" || CONFIG_NAME.test(base)) enqueue(path);
  }
  for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
    const abs = path.startsWith("/") ? path : join(root, path);
    if (!isRegularFile(abs)) continue;
    // An inherited config may have any name, so every file reached through extends is read.
    if (basename(path) === "package.json") continue;
    for (const spec of extendsOf(readFileSync(abs, "utf8"))) {
      const target = resolveExtends(abs, spec, root);
      if (target === undefined) continue;
      enqueue(configKey(root, target));
    }
  }
  return [...found].sort();
}

/**
 * Symlink targets in every `node_modules`, including nested workspace installs. The local skip's
 * fingerprint only reads the root.
 */
export function workspaceLinks(root: string): string {
  const lines: string[] = [];
  const walk = (dir: string, rel: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.name === "node_modules" && entry.isDirectory()) {
        recordNodeModules(join(dir, entry.name), child, lines);
        continue;
      }
      if (entry.isDirectory()) walk(join(dir, entry.name), child);
    }
  };
  if (existsSync(root)) walk(root, "");
  return sha(lines.join("\n"));
}

function recordNodeModules(dir: string, rel: string, lines: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    const child = `${rel}/${entry.name}`;
    if (entry.isSymbolicLink()) lines.push(`${child}->${readlinkSync(abs)}`);
    else lines.push(child);
    if (entry.name.startsWith("@") && entry.isDirectory()) {
      recordNodeModules(abs, child, lines);
      continue;
    }
    // A linked package may itself contain node_modules; record those links too.
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      const nested = join(abs, "node_modules");
      try {
        if (statSync(nested).isDirectory()) recordNodeModules(nested, `${child}/node_modules`, lines);
      } catch {
        // No nested install.
      }
    }
  }
}

/**
 * What bare-specifier resolution reads: Bun's version and `--conditions`, every package.json,
 * every tsconfig or jsconfig on disk (and the configs they extend), and workspace links.
 */
export function resolutionConfig(listed: readonly string[], root: string): string {
  const names = resolutionFiles(listed, root);
  return sha(
    [
      `bun=${Bun.version}`,
      `execArgv=${process.execArgv.join("\0")}`,
      `links=${workspaceLinks(root)}`,
      ...names.map((path) => {
        const abs = path.startsWith("/") ? path : join(root, path);
        return `${path}=${isRegularFile(abs) ? fileHash(abs) : "absent"}`;
      }),
    ].join("\n"),
  );
}

const knownHash = (known: ReadonlySet<string>): string => sha([...known].sort().join("\n"));

const cachePath = (root: string, outDir: string): string => join(root, outDir, GRAPH_CACHE_FILE);

function readCache(root: string, outDir: string): Cache | undefined {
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
  const tmp = `${dest}.${process.pid}.tmp`;
  try {
    mkdirSync(join(root, outDir), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(cache)}\n`);
    renameSync(tmp, dest);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // The temp file may never have been created.
    }
    // The cache is an optimisation: a run that cannot write it still checks the tree.
  }
}

export interface GraphCache {
  /** A file with cached imports when its content hash still matches. */
  file(relativePath: string, content: string): FileMeta;
  /** The graph over `files`, resolving only what the cache cannot restore. */
  graph(files: ReadonlyMap<string, FileMeta>, known?: ReadonlySet<string>): ImportGraph;
  /** Write imports (and edges, when a graph was built) for the next run. */
  save(files: ReadonlyMap<string, FileMeta>, known?: ReadonlySet<string>): void;
}

/** Open the cache for this tree. A missing, unreadable, or other-Bun cache is a cold start. */
export function openGraphCache(root: string, outDir: string, listed: readonly string[]): GraphCache {
  const loaded = readCache(root, outDir);
  // Imports come from Bun's scanner: a cache written by another Bun is not trusted at all.
  const previous = loaded !== undefined && loaded.bun === Bun.version ? loaded : undefined;
  const config = resolutionConfig(listed, root);
  const configMatches = previous !== undefined && previous.config === config;
  let built: { known: string; resolved: Map<string, ResolvedImport[]> } | undefined;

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
      const knownKey = knownHash(known);
      const edgesReusable = configMatches && previous !== undefined && previous.known === knownKey;
      const reused = new Map<string, ResolvedImport[]>();
      const stale = new Map<string, FileMeta>();
      for (const file of files.values()) {
        const hash = sha(file.content);
        const hit = previous?.files[file.relativePath];
        const edges = hit?.edges;
        if (
          edgesReusable &&
          hit !== undefined &&
          hit.hash === hash &&
          edges !== undefined &&
          edges.every((edge) => known.has(edge.to))
        ) {
          graphCacheStats.reusedEdges++;
          reused.set(file.relativePath, edges);
        } else {
          stale.set(file.relativePath, file);
        }
      }
      const fresh = stale.size > 0 ? resolveImports(root, stale, known) : new Map<string, ResolvedImport[]>();
      if (stale.size > 0) graphCacheStats.resolved += stale.size;
      // File-read order, so importers() matches a cold run after a one-file edit.
      const resolved = new Map<string, ResolvedImport[]>();
      for (const file of files.values()) {
        const edges = reused.get(file.relativePath) ?? fresh.get(file.relativePath) ?? [];
        resolved.set(file.relativePath, edges);
      }
      built = { known: knownKey, resolved };
      return graphFromResolved(resolved);
    },
    save(files, known = new Set(files.keys())) {
      const next: Record<string, CachedFile> = { ...(configMatches ? previous?.files : {}) };
      const knownKey = knownHash(known);
      const keepEdges = built !== undefined && built.known === knownKey;
      for (const file of files.values()) {
        const imports = rememberedImports(file);
        if (imports === undefined) continue;
        const hash = sha(file.content);
        const edges = keepEdges ? built?.resolved.get(file.relativePath) : undefined;
        next[file.relativePath] =
          edges === undefined ? { hash, imports: [...imports] } : { hash, imports: [...imports], edges };
      }
      const listedSet = new Set(listed);
      for (const path of Object.keys(next)) if (!listedSet.has(path)) delete next[path];
      writeCache(root, outDir, {
        version: VERSION,
        bun: Bun.version,
        config,
        known: keepEdges ? knownKey : (previous?.known ?? knownKey),
        files: next,
      });
    },
  };
}

/** Temp siblings left by a crashed write; tests assert none remain. */
export const cacheTempFiles = (root: string, outDir: string): string[] => {
  const dir = join(root, outDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.startsWith(`${GRAPH_CACHE_FILE}.`) && name.endsWith(".tmp"));
};
