import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { type Config, findRoot, parseConfig } from "../config.js";
import { listFiles } from "../engine/files.js";
import type { DoctorSnapshot, PackageManifest } from "./types.js";

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/** Bun's default discovery: `*.test.*`, `*_test.*`, `*.spec.*`, `*_spec.*` in a script extension. */
const TEST = /(?:^|\/)[^/]*[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
const IGNORED_TREE = /(?:^|\/)(?:fixtures|samples|templates)\//;
const ESLINT = /(?:^|\/)(?:eslint\.config\.[^/]+|\.eslintrc(?:\.[^/]+)?)$/;
const PRETTIER = /(?:^|\/)(?:\.prettierrc(?:\.[^/]+)?|prettier\.config\.[^/]+)$/;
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
  const packageText = readOptional(root, "package.json");
  const parsed = packageText === undefined ? undefined : parseManifest("package.json", packageText);
  const packageJsonError = parsed !== undefined && "error" in parsed ? parsed.error : undefined;
  const rootManifest = parsed !== undefined && !("error" in parsed) ? parsed : undefined;
  const doneToml = readOptional(root, "done.toml");
  const parsedDone = doneToml === undefined ? undefined : parseDone(doneToml, root);
  const bunfig = readOptional(root, "bunfig.toml");
  const parsedBunfig = parseBunfig(bunfig);
  const projectFiles = files.filter((file) => !IGNORED_TREE.test(file));
  return {
    root,
    files,
    rootManifest,
    packageJsonError,
    doneToml,
    doneTomlError: parsedDone?.error,
    doneConfig: parsedDone?.config,
    bunfig,
    bunfigData: parsedBunfig.data,
    bunfigError: parsedBunfig.error,
    sourceFileCount: projectFiles.filter((file) => SOURCE.test(file) && !isTestFile(file)).length,
    testFileCount: projectFiles.filter((file) => isTestFile(file)).length,
    hasTsconfig: files.includes("tsconfig.json"),
    biomeConfig: files.includes("biome.json")
      ? "biome.json"
      : files.includes("biome.jsonc")
        ? "biome.jsonc"
        : undefined,
    hasEslint: projectFiles.some((file) => ESLINT.test(file)),
    hasPrettier:
      projectFiles.some((file) => PRETTIER.test(file)) ||
      (rootManifest !== undefined &&
        ("prettier" in allDeps(rootManifest) || rootManifest.scripts?.["format"]?.includes("prettier") === true)),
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

export function isTestFile(path: string): boolean {
  return TEST.test(path);
}

function parseDone(text: string, root: string): { config: Config | undefined; error: string | undefined } {
  try {
    return { config: parseConfig(text, root), error: undefined };
  } catch (error) {
    return { config: undefined, error: error instanceof Error ? error.message : String(error) };
  }
}

function readOptional(root: string, path: string): string | undefined {
  const full = join(root, path);
  return existsSync(full) ? readFileSync(full, "utf8") : undefined;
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
