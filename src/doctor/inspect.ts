import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { findRoot, parseConfig } from "../config.js";
import { listFiles } from "../engine/files.js";
import type { DoctorSnapshot, PackageManifest, TextFile } from "./types.js";

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST = /\.(?:spec|test)\.[^/.]+$/;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const AGENT_FILE =
  /(?:^|\/)(?:CLAUDE|AGENTS)\.md$|^\.claude\/|^skills\/|(?:^|\/)review[^/]*\.(?:md|ts)$|^\.cursor\/(?:skills|rules)\//;
const ESLINT = /(?:^|\/)(?:eslint\.config\.[^/]+|\.eslintrc(?:\.[^/]+)?)$/;
const PRETTIER = /(?:^|\/)(?:\.prettierrc(?:\.[^/]+)?|prettier\.config\.[^/]+)$/;
const RULE = /(?:^|\/)scripts\/rules\/[^/]+\.rule\.ts$/;
const HOOK = /^(?:\.githooks|\.husky)\/(?:pre-commit|pre-push)$|^lefthook\.ya?ml$/;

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
  return {
    root,
    files,
    manifests,
    rootManifest: manifests.find((manifest) => manifest.path === "package.json"),
    packageJsonError,
    doneToml,
    doneTomlError: doneToml === undefined ? undefined : configError(doneToml, root),
    bunfig: readOptional(root, "bunfig.toml"),
    workflows: readMatching(root, files, WORKFLOW),
    agentFiles: readMatching(root, files, AGENT_FILE),
    sourceFileCount: files.filter((file) => SOURCE.test(file) && !TEST.test(file)).length,
    testFileCount: files.filter((file) => TEST.test(file)).length,
    hasTsconfig: files.includes("tsconfig.json"),
    hasBiome: files.includes("biome.json") || files.includes("biome.jsonc"),
    hasEslint: files.some((file) => ESLINT.test(file)),
    hasPrettier:
      files.some((file) => PRETTIER.test(file)) ||
      manifests.some(
        (manifest) => "prettier" in allDeps(manifest) || manifest.scripts?.["format"]?.includes("prettier") === true,
      ),
    hasProjectRules: files.some((file) => RULE.test(file)),
    hasHooks: files.some((file) => HOOK.test(file)),
    packageVersion: currentVersion(),
  };
}

export function allDeps(manifest: PackageManifest): Record<string, string> {
  return { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies };
}

export function bunfigHas(text: string | undefined, name: "lint" | "fmt" | "test"): boolean {
  if (text === undefined) return false;
  const header = new RegExp(`^\\[{1,2}${name}(?:\\.[^\\]]+)?\\]{1,2}$`);
  for (const line of text.split("\n")) {
    const code = line.replace(/#.*$/, "").trim();
    if (header.test(code)) return true;
  }
  return false;
}

export function workspacePackageCount(snapshot: DoctorSnapshot): number {
  const nested = snapshot.manifests.filter((manifest) => manifest.path !== "package.json").length;
  if (nested > 0) return nested;
  const workspaces = snapshot.rootManifest?.workspaces;
  if (Array.isArray(workspaces)) return workspaces.length;
  if (typeof workspaces === "object" && workspaces !== null && "packages" in workspaces) {
    const packages = workspaces["packages"];
    if (Array.isArray(packages)) return packages.length;
  }
  return 0;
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

function currentVersion(): string {
  return (JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8")) as { version: string })
    .version;
}
