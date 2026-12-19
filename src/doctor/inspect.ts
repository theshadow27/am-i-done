import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { findRoot, parseConfig } from "../config.js";
import { listFiles, matchesAny } from "../engine/files.js";
import type { DoctorSnapshot, PackageManifest, TextFile } from "./types.js";

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST = /\.(?:spec|test)\.[^/.]+$/;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const IGNORED_TREE = /(?:^|\/)(?:fixtures|samples|templates)\//;
/** Instruction and skill docs only: product source and settings JSON are not agent workflow. */
const AGENT_FILE =
  /(?:^|\/)(?:CLAUDE|AGENTS)\.md$|^\.claude\/.+\.md$|^\.cursor\/rules\/|^\.github\/copilot-instructions\.md$|^skills\/.+\.md$/;
const REVIEW_FILE = /^scripts\/review-pr\.[^/]+$|(?:^|\/)skills\/[^/]*review[^/]*(?:\/|$)/;
const ESLINT = /(?:^|\/)(?:eslint\.config\.[^/]+|\.eslintrc(?:\.[^/]+)?)$/;
const PRETTIER = /(?:^|\/)(?:\.prettierrc(?:\.[^/]+)?|prettier\.config\.[^/]+)$/;
const RULE = /(?:^|\/)scripts\/rules\/[^/]+\.rule\.ts$/;
const HOOK = /^(?:\.githooks|\.husky)\/(?:pre-commit|pre-push)$|^lefthook\.ya?ml$/;
const TMP_PRELOAD = /^(?:am-i-done\/tmp\/preload|am-i-done\/tmp-preload|(?:.*\/)?tmp-preload\.[cm]?[jt]s)$/;

/** The directory doctor will scan. A missing path, or a file, is unreadable as a target. */
export function targetRoot(cwd: string, path: string | undefined): string {
  const start = path === undefined ? cwd : resolve(cwd, path);
  assertDirectory(start);
  if (path !== undefined) return start;
  return findRoot(start) ?? start;
}

function assertDirectory(path: string): void {
  try {
    if (!statSync(path).isDirectory()) throw new Error(`${path} is not a directory`);
  } catch (error) {
    if (error instanceof Error && error.message === `${path} is not a directory`) throw error;
    throw new Error(`cannot read ${path}`, { cause: error });
  }
}

/** Read the repository once. Checks then run against this snapshot alone. */
export function inspect(root: string): DoctorSnapshot {
  const files = listFiles(root);
  const manifests: PackageManifest[] = [];
  let packageJsonError: string | undefined;
  for (const path of files.filter((file) => file === "package.json" || file.endsWith("/package.json"))) {
    const text = readFileSync(join(root, path), "utf8");
    const parsed = parseManifest(path, text);
    if ("error" in parsed) {
      if (path === "package.json") packageJsonError = parsed.error;
      continue;
    }
    manifests.push(parsed);
  }
  const doneToml = readOptional(root, "done.toml");
  const bunfig = readOptional(root, "bunfig.toml");
  const parsedBunfig = parseBunfig(bunfig);
  const rootManifest = manifests.find((manifest) => manifest.path === "package.json");
  const projectFiles = files.filter((file) => !IGNORED_TREE.test(file));
  return {
    root,
    files,
    manifests,
    rootManifest,
    packageJsonError,
    doneToml,
    doneTomlError: doneToml === undefined ? undefined : configError(doneToml, root),
    bunfig,
    bunfigData: parsedBunfig.data,
    bunfigError: parsedBunfig.error,
    workflows: readMatching(root, files, WORKFLOW),
    agentFiles: readMatching(root, projectFiles, AGENT_FILE),
    reviewFiles: readMatching(root, projectFiles, REVIEW_FILE),
    hookFiles: readMatching(root, files, HOOK),
    sourceFileCount: projectFiles.filter((file) => SOURCE.test(file) && !TEST.test(file)).length,
    testFileCount: projectFiles.filter((file) => TEST.test(file)).length,
    hasTsconfig: files.includes("tsconfig.json"),
    biomeConfig: files.includes("biome.json")
      ? "biome.json"
      : files.includes("biome.jsonc")
        ? "biome.jsonc"
        : undefined,
    hasEslint: projectFiles.some((file) => ESLINT.test(file)),
    hasPrettier:
      projectFiles.some((file) => PRETTIER.test(file)) ||
      manifests
        .filter((manifest) => !IGNORED_TREE.test(manifest.path))
        .some(
          (manifest) => "prettier" in allDeps(manifest) || manifest.scripts?.["format"]?.includes("prettier") === true,
        ),
    hasProjectRules: projectFiles.some((file) => RULE.test(file)),
    sharedZodTypes: detectsSharedZodTypes(root, files, manifests, rootManifest),
    resolvedAmIDone: resolvedVersion(root),
    packageVersion: currentVersion(),
  };
}

export function allDeps(manifest: PackageManifest): Record<string, string> {
  return { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies };
}

export function parseBunfig(text: string | undefined): {
  data: Record<string, unknown> | undefined;
  error: string | undefined;
} {
  if (text === undefined) return { data: undefined, error: undefined };
  try {
    return { data: Bun.TOML.parse(text) as Record<string, unknown>, error: undefined };
  } catch (error) {
    return { data: undefined, error: error instanceof Error ? error.message : String(error) };
  }
}

export function bunfigHas(data: Record<string, unknown> | undefined, name: "lint" | "fmt" | "test"): boolean {
  const value = data?.[name];
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function bunfigPreloadsTmp(data: Record<string, unknown> | undefined): boolean {
  const test = data?.["test"];
  if (typeof test !== "object" || test === null || Array.isArray(test)) return false;
  const preload = (test as Record<string, unknown>)["preload"];
  const entries = typeof preload === "string" ? [preload] : Array.isArray(preload) ? preload : [];
  return entries.some((entry) => typeof entry === "string" && TMP_PRELOAD.test(entry.replace(/^\.\//, "")));
}

export function workspaceGlobs(manifest: PackageManifest | undefined): string[] {
  const workspaces = manifest?.workspaces;
  const raw = Array.isArray(workspaces)
    ? workspaces
    : typeof workspaces === "object" && workspaces !== null && "packages" in workspaces
      ? workspaces["packages"]
      : [];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.replace(/^\.\//, "").replace(/\/$/, ""));
}

/** Nested package.json files whose directory matches a root `workspaces` glob. */
export function workspaceManifests(
  manifests: readonly PackageManifest[],
  rootManifest: PackageManifest | undefined,
): PackageManifest[] {
  const globs = workspaceGlobs(rootManifest);
  if (globs.length === 0) return [];
  const include = globs.filter((glob) => !glob.startsWith("!"));
  const exclude = globs.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1));
  return manifests.filter((manifest) => {
    if (manifest.path === "package.json") return false;
    const dir = dirname(manifest.path);
    return matchesAny(include, dir) && !matchesAny(exclude, dir);
  });
}

export function workspacePackageCount(snapshot: DoctorSnapshot): number {
  return workspaceManifests(snapshot.manifests, snapshot.rootManifest).length;
}

function detectsSharedZodTypes(
  root: string,
  files: readonly string[],
  manifests: readonly PackageManifest[],
  rootManifest: PackageManifest | undefined,
): boolean {
  const members = workspaceManifests(manifests, rootManifest);
  for (const manifest of members) {
    const isTypes =
      manifest.name === "types" ||
      manifest.name?.endsWith("/types") === true ||
      /(?:^|\/)types\/package\.json$/.test(manifest.path);
    if (!isTypes || !("zod" in allDeps(manifest))) continue;
    const prefix = `${dirname(manifest.path)}/`;
    if (
      files.some(
        (file) => file.startsWith(prefix) && SOURCE.test(file) && !TEST.test(file) && definesZodSchemas(root, file),
      )
    )
      return true;
  }
  if (rootManifest !== undefined && "zod" in allDeps(rootManifest)) {
    return files.some(
      (file) =>
        (file === "src/types.ts" || file.startsWith("src/types/")) &&
        SOURCE.test(file) &&
        !TEST.test(file) &&
        definesZodSchemas(root, file),
    );
  }
  return false;
}

function definesZodSchemas(root: string, path: string): boolean {
  const text = stripComments(readFileSync(join(root, path), "utf8"));
  return zodBindings(text).some((binding) =>
    new RegExp(`\\b${binding}\\.(?:object|string|number|enum|union|array|discriminatedUnion)\\s*\\(`).test(text),
  );
}

/** Local names bound by a value import of `zod` or `zod/v4`. */
export function zodBindings(text: string): string[] {
  const names: string[] = [];
  const named = /import\s+(?!type\b)\{([^}]+)\}\s+from\s+["']zod(?:\/v4)?["']/g;
  for (const match of text.matchAll(named)) {
    for (const part of (match[1] ?? "").split(",")) {
      const piece = part.trim();
      if (piece === "" || piece.startsWith("type ")) continue;
      const alias = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(piece);
      const local = alias?.[1] ?? /^([A-Za-z_$][\w$]*)$/.exec(piece)?.[1];
      if (local !== undefined) names.push(local);
    }
  }
  const star = /import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+["']zod(?:\/v4)?["']/g;
  for (const match of text.matchAll(star)) if (match[1] !== undefined) names.push(match[1]);
  return names;
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function parseManifest(path: string, text: string): PackageManifest | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { error: "package.json is not an object" };
  const record = raw as Record<string, unknown>;
  const manifest: PackageManifest = {
    path,
    dependencies: stringMap(record["dependencies"]),
    devDependencies: stringMap(record["devDependencies"]),
    peerDependencies: stringMap(record["peerDependencies"]),
  };
  if (typeof record["name"] === "string") manifest.name = record["name"];
  if (typeof record["packageManager"] === "string") manifest.packageManager = record["packageManager"];
  if (record["workspaces"] !== undefined) manifest.workspaces = record["workspaces"];
  const scripts = stringMap(record["scripts"]);
  if (Object.keys(scripts).length > 0) manifest.scripts = scripts;
  return manifest;
}

function stringMap(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

function configError(text: string, root: string): string | undefined {
  try {
    parseConfig(text, root);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function readOptional(root: string, path: string): string | undefined {
  const full = join(root, path);
  return existsSync(full) ? readFileSync(full, "utf8") : undefined;
}

function readMatching(root: string, files: readonly string[], pattern: RegExp): TextFile[] {
  return files
    .filter((path) => pattern.test(path))
    .map((path) => ({ path, text: readFileSync(join(root, path), "utf8") }));
}

function resolvedVersion(root: string): string | undefined {
  const installed = readOptional(root, "node_modules/am-i-done/package.json");
  if (installed !== undefined) {
    try {
      const raw = JSON.parse(installed) as { version?: unknown };
      if (typeof raw.version === "string") return raw.version;
    } catch {
      // Fall through to the lockfile: a broken install is not a resolved version.
    }
  }
  const lock = readOptional(root, "bun.lock");
  return lock === undefined ? undefined : lockfileVersion(lock);
}

/** The root `am-i-done` package entry, not a scoped lookalike elsewhere in the lockfile. */
export function lockfileVersion(text: string): string | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/,(\s*[}\]])/g, "$1")) as unknown;
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const packages = (raw as Record<string, unknown>)["packages"];
  if (typeof packages !== "object" || packages === null) return undefined;
  const entry = (packages as Record<string, unknown>)["am-i-done"];
  const id = Array.isArray(entry) ? entry[0] : undefined;
  return typeof id === "string" ? /^am-i-done@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(id)?.[1] : undefined;
}

function currentVersion(): string {
  return (JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8")) as { version: string })
    .version;
}
