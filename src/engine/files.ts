import { existsSync } from "node:fs";
import { extname, join } from "node:path";

import { gitIn } from "../fingerprint.js";
import type { FileMeta } from "./rule.js";

const SCRIPT_LOADERS: Record<string, Bun.JavaScriptLoader> = {
  ts: "ts",
  mts: "ts",
  cts: "ts",
  tsx: "tsx",
  js: "js",
  mjs: "js",
  cjs: "js",
  jsx: "jsx",
};

/** Never project source, whatever `.gitignore` says. */
const NEVER = /(?:^|\/)(?:node_modules|\.git)\//;
/** Without git to say what is ignored, build output is assumed to be. */
const ARTIFACTS = /(?:^|\/)(?:node_modules|\.git|dist|build|coverage|\.next|\.am-i-done)\//;

/**
 * The project's files, relative to `root`: what git tracks plus untracked files it does not ignore,
 * so `.gitignore` is honoured exactly; outside a git repository, every file but build output
 * (`dist`, `build`, `coverage`, `.next`). Either way, nothing under `node_modules` or `.git`.
 */
export function listFiles(root: string): string[] {
  const git = gitIn(root).run(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (git !== undefined) {
    const listed = new Set(git.split("\0").filter(Boolean));
    return [...listed].filter((path) => !NEVER.test(path) && existsSync(join(root, path))).sort();
  }
  return [...new Bun.Glob("**/*").scanSync({ cwd: root, dot: true })].filter((path) => !ARTIFACTS.test(path)).sort();
}

/** How many files this process has scanned for imports. The graph cache's tests read it. */
let scans = 0;
export const importScans = (): number => scans;
export const resetImportScans = (): void => {
  scans = 0;
};

const remembered = new WeakMap<FileMeta, readonly string[]>();

/** Imports already parsed or restored from the cache, without scanning. */
export const rememberedImports = (file: FileMeta): readonly string[] | undefined => remembered.get(file);

const unread = new WeakSet<FileMeta>();

/** Whether the scanner could not read the file's imports (JSX in a `.js` file, a syntax error), so that `imports` is empty. */
export const importsUnread = (file: FileMeta): boolean => file.imports.length === 0 && unread.has(file);

/**
 * A file as rules see it. Its imports are parsed on first use, unless `seed` already has them
 * (from the graph cache).
 */
export function fileMeta(root: string, relativePath: string, content: string, seed?: readonly string[]): FileMeta {
  const ext = extname(relativePath).slice(1);
  const meta: FileMeta = {
    path: join(root, relativePath),
    relativePath,
    ext,
    content,
    isTest: /\.(?:spec|test)\.[^/.]+$/.test(relativePath),
    get imports() {
      const known = remembered.get(meta);
      if (known !== undefined) return known;
      const scanned = importsOf(content, SCRIPT_LOADERS[ext]);
      if (scanned === undefined) unread.add(meta);
      const parsed = scanned ?? [];
      remembered.set(meta, parsed);
      return parsed;
    },
  };
  if (seed !== undefined) remembered.set(meta, seed);
  return meta;
}

function importsOf(content: string, loader: Bun.JavaScriptLoader | undefined): string[] | undefined {
  if (loader === undefined) return [];
  scans++;
  try {
    // The scanner refuses a `#!` line, which would leave a command's entry point with no imports.
    return new Bun.Transpiler({ loader }).scanImports(content.replace(/^#!.*/, "")).map((i) => i.path);
  } catch {
    return undefined;
  }
}

const globs = new Map<string, Bun.Glob>();

/** Whether `path` matches any of `patterns`. */
export function matchesAny(patterns: readonly string[], path: string): boolean {
  return patterns.some((pattern) => {
    const glob = globs.get(pattern) ?? new Bun.Glob(pattern);
    globs.set(pattern, glob);
    return glob.match(path);
  });
}
