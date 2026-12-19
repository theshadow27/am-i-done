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

/** A file as rules see it. Its imports are parsed on first use. */
export function fileMeta(root: string, relativePath: string, content: string): FileMeta {
  const ext = extname(relativePath).slice(1);
  let imports: readonly string[] | undefined;
  return {
    path: join(root, relativePath),
    relativePath,
    ext,
    content,
    isTest: /\.(?:spec|test)\.[^/.]+$/.test(relativePath),
    get imports() {
      imports ??= importsOf(content, SCRIPT_LOADERS[ext]);
      return imports;
    },
  };
}

function importsOf(content: string, loader: Bun.JavaScriptLoader | undefined): string[] {
  if (loader === undefined) return [];
  try {
    return new Bun.Transpiler({ loader }).scanImports(content).map((i) => i.path);
  } catch {
    return [];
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
