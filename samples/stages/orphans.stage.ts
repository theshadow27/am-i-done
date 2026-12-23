import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import type { Stage } from "am-i-done";

/**
 * A module nothing live imports still gets typechecked, linted and kept "covered" by its own spec,
 * so it looks healthy while being dead weight. This stage walks the import graph from the entry
 * points and fails on every source module the walk never reaches.
 *
 * Specs keep nothing alive: a spec is never an entry point and never reported, so a module that
 * only its spec imports is an orphan. Entry points are the targets named by package.json `main`,
 * `module`, `exports` and `bin`, plus ENTRY_GLOBS below (files run by hand or by CI).
 *
 * It fails closed. No source files, or no entry point that resolves to a file, fails the stage
 * instead of passing by checking nothing.
 *
 * What it does not catch, on purpose:
 * - Only relative imports are followed. A package name (`@example/ui`) is not resolved, so a
 *   workspace that reaches its siblings through package names needs each sibling's own entry
 *   points, or a resolver of your own.
 * - Imports are followed per file, not per name: a barrel that re-exports a module keeps it alive
 *   even if nobody asks the barrel for it.
 * - Type-only imports (`import type`, `export type ... from`) keep a module alive, since its types
 *   are in use. The parser erases them, so they are found by a pattern, which a commented-out
 *   type import also matches.
 * - A non-script file an import names (`./data.json`, `./style.css`) counts as reached but is never
 *   scanned, and is never reported itself since only script sources are checked.
 * - Only string-literal dynamic imports are seen. A plug-in loaded by a directory scan is never
 *   imported: add its glob to ENTRY_GLOBS, or pass your own globs to `orphansStage`.
 */

/** Directories whose modules are checked for being reachable. */
const SOURCE_GLOBS = ["src/**/*.{ts,tsx,mts,cts}"];
/** Files that run without being imported. */
const ENTRY_GLOBS = ["scripts/*.ts"];

/** Only these are parsed for imports; a JSON or CSS file an import names is a leaf. */
const SCRIPT = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.(spec|test)\.[cm]?tsx?$|\.d\.[cm]?ts$|(^|\/)(fixtures|__tests__)\//;
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];
// A TypeScript file is imported by the extension it compiles to.
const JS_TO_TS: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/** In a `.ts` file `<T>() => x` is a generic arrow function; the `tsx` loader reads it as JSX and throws. */
const TYPESCRIPT = /\.[cm]?ts$/;
const loaders = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };
/** `import type { A } from "./a"`, `export type { A } from "./a"`, `import("./a").A` in a type. */
const TYPE_IMPORT = /\b(?:import|export)\s+type\b[^;]*?\bfrom\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

/** Every specifier `code`, the text of `file`, imports: values and types alike. */
export function importsOf(file: string, code: string): string[] {
  const types = [...code.matchAll(TYPE_IMPORT)].map((m) => (m[1] ?? m[2]) as string);
  // The scanner refuses a `#!` line, which a command's entry point starts with.
  const transpiler = TYPESCRIPT.test(file) ? loaders.ts : loaders.tsx;
  return [...transpiler.scanImports(code.replace(/^#!.*/, "")).map((i) => i.path), ...types];
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

/** The file a relative specifier names, or `undefined`. Bare package names are not followed. */
export function resolveImport(from: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(dirname(from), specifier);
  const ext = /\.[a-z]+$/.exec(specifier)?.[0] ?? "";
  const candidates = [
    base,
    ...(JS_TO_TS[ext] ?? []).map((e) => base.slice(0, -ext.length) + e),
    ...EXTENSIONS.map((e) => base + e),
    ...EXTENSIONS.map((e) => join(base, `index${e}`)),
  ];
  return candidates.find(isFile);
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(strings);
}

/** Files package.json names as entry points. A target that is not a file (a build output) is skipped. */
export function packageEntries(root: string): string[] {
  let manifest: Record<string, unknown> = {};
  try {
    manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch {
    return [];
  }
  const targets = ["main", "module", "exports", "bin"].flatMap((k) => strings(manifest[k]));
  return targets.map((t) => resolve(root, t)).filter(isFile);
}

function globFiles(root: string, patterns: string[]): string[] {
  return patterns.flatMap((p) => [...new Bun.Glob(p).scanSync({ cwd: root })].map((f) => resolve(root, f)));
}

/** Every file reachable from `entries` through relative imports. */
export function reachable(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...entries];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    if (!SCRIPT.test(file)) continue;
    for (const path of importsOf(file, readFileSync(file, "utf8"))) {
      const target = resolveImport(file, path);
      if (target !== undefined) queue.push(target);
    }
  }
  return seen;
}

export interface Reachability {
  sources: number;
  entries: number;
  orphans: string[];
}

export function unreachedModules(root: string, entryGlobs: string[] = ENTRY_GLOBS): Reachability {
  const rel = (f: string) => relative(root, f);
  const sources = globFiles(root, SOURCE_GLOBS).filter((f) => !TEST_FILE.test(rel(f)));
  const entries = [...packageEntries(root), ...globFiles(root, entryGlobs)].filter((f) => !TEST_FILE.test(rel(f)));
  const live = reachable(entries);
  return {
    sources: sources.length,
    entries: entries.length,
    orphans: sources
      .filter((f) => !live.has(f))
      .map(rel)
      .sort(),
  };
}

/** The stage, for a project whose entry points are `entryGlobs` and what package.json names. */
export const orphansStage = (entryGlobs: string[]) =>
  ({
    id: "orphans",
    description: "Every source module is reachable from an entry point",
    command: async ({ root }) => {
      const { sources, entries, orphans } = unreachedModules(root, entryGlobs);
      if (sources === 0) return { success: false, error: `no source files matched ${SOURCE_GLOBS.join(", ")}` };
      if (entries === 0)
        return {
          success: false,
          error: `no entry point resolved (package.json main/module/exports/bin, ${entryGlobs.join(", ")})`,
        };
      if (orphans.length === 0)
        return { success: true, output: `${sources} modules, all reachable from ${entries} entry point(s)` };
      return { success: false, error: `${orphans.length} orphan module(s)`, output: orphans.join("\n") };
    },
    onFailure: [
      "Delete the module and its spec, or import it from live code.",
      "A module loaded by a directory scan or by a framework is never imported: add its glob to the entry globs.",
    ],
  }) satisfies Stage;

export default orphansStage(ENTRY_GLOBS);
