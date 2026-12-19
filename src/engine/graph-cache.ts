import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { sha } from "../fingerprint.js";
import { fileMeta, rememberedImports } from "./files.js";
import { graphFromResolved, type ImportGraph, type ResolvedImport, resolveImports } from "./graph.js";
import { type FileMeta, SCRIPT_EXTENSIONS } from "./rule.js";

/**
 * Parsed imports and the resolved graph, reused across runs.
 *
 * Each file's imports are keyed on its content hash. Resolved edges also depend on the set of
 * project files (a new `index.ts` can make `./dir` resolve) and on the files that decide how a
 * bare specifier lands (`tsconfig.json`, every `package.json`) plus Bun's version. A mismatch
 * drops the stale part: a cached edge is never used for a file whose hash, or whose resolution
 * inputs, have changed, so a cycle cannot hide behind yesterday's graph.
 *
 * The cache lives under the run's `out_dir` (`.am-i-done` by default), which git ignores.
 */

export const GRAPH_CACHE_FILE = "import-graph.json";
const VERSION = 1;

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

/** `tsconfig.json` and every `package.json`: what bare-specifier resolution reads. */
export function resolutionConfig(listed: readonly string[], root: string): string {
  const names = listed.filter((path) => {
    const base = basename(path);
    return base === "package.json" || base === "tsconfig.json";
  });
  return sha(
    [`bun=${Bun.version}`, ...names.map((path) => `${path}=${sha(readFileSync(join(root, path)))}`)].join("\n"),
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

function writeCache(root: string, outDir: string, cache: Cache): void {
  try {
    mkdirSync(join(root, outDir), { recursive: true });
    writeFileSync(cachePath(root, outDir), `${JSON.stringify(cache)}\n`);
  } catch {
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

/** Open the cache for this tree. A missing or unreadable file is a cold start, not a failure. */
export function openGraphCache(root: string, outDir: string, listed: readonly string[]): GraphCache {
  const previous = readCache(root, outDir);
  const config = resolutionConfig(listed, root);
  const configMatches = previous !== undefined && previous.bun === Bun.version && previous.config === config;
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
      const resolved = new Map<string, ResolvedImport[]>();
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
          resolved.set(file.relativePath, edges);
        } else {
          stale.set(file.relativePath, file);
        }
      }
      if (stale.size > 0) {
        graphCacheStats.resolved += stale.size;
        for (const [path, edges] of resolveImports(root, stale, known)) resolved.set(path, edges);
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
