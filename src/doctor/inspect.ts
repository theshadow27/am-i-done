import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { findRoot, parseConfig } from "../config.js";
import { listFiles } from "../engine/files.js";
import type { ConfigFile, DoctorSnapshot, PackageManifest, Workflow } from "./types.js";

const SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/** The names `bun test` picks up. A looser pattern counts `notes.test.md`, and misses `a_test.ts`. */
const TEST = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
/** Files there to be copied or tested against. They say nothing about how this project is set up. */
const NOT_THE_PROJECT = /(?:^|\/)(?:fixtures|samples|examples|templates)\//;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const LOCKED = /^am-i-done@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)$/;

/** The directory doctor will scan. A missing path, or a file, is unreadable as a target. */
export function targetRoot(cwd: string, path: string | undefined): string {
  const start = resolve(cwd, path ?? ".");
  const stat = statSync(start, { throwIfNoEntry: false });
  if (stat === undefined) throw new Error(`cannot read ${start}`);
  if (!stat.isDirectory()) throw new Error(`${start} is not a directory`);
  return path === undefined ? (findRoot(start) ?? start) : start;
}

/** Read the repository once. Checks then run against this snapshot alone. */
export function inspect(root: string): DoctorSnapshot {
  const files = listFiles(root).filter((file) => !NOT_THE_PROJECT.test(file));
  return {
    root,
    files,
    testFiles: files.filter((file) => TEST.test(file)),
    sourceFiles: files.filter((file) => SCRIPT.test(file) && !TEST.test(file)),
    packageJson: configFile(root, "package.json", parseManifest),
    doneToml: configFile(root, "done.toml", (text) => parseConfig(text, root)),
    bunfig: configFile(root, "bunfig.toml", (text) => record(Bun.TOML.parse(text))),
    workflows: files.filter((file) => WORKFLOW.test(file)).flatMap((file) => workflow(root, file)),
    installedVersion: installedVersion(root),
    lockedVersion: lockedVersion(root),
    packageVersion: ownVersion(),
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `value` when it is an object, else an empty one. */
export function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function readOptional(root: string, path: string): string | undefined {
  const full = join(root, path);
  return existsSync(full) ? readFileSync(full, "utf8") : undefined;
}

function configFile<T>(root: string, path: string, parse: (text: string) => T): ConfigFile<T> {
  const text = readOptional(root, path);
  if (text === undefined) return { state: "missing" };
  try {
    return { state: "parsed", data: parse(text) };
  } catch (error) {
    return { state: "invalid", error: error instanceof Error ? error.message : String(error) };
  }
}

function parseManifest(text: string): PackageManifest {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw)) throw new Error("not an object");
  const { name, packageManager } = raw;
  const tables = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
  return {
    name: typeof name === "string" ? name : undefined,
    packageManager: typeof packageManager === "string" ? packageManager : undefined,
    scripts: new Map(strings(raw["scripts"])),
    dependencies: specs(tables.map((table) => raw[table])),
    overrides: specs([raw["overrides"], raw["resolutions"]]),
  };
}

function strings(value: unknown): [string, string][] {
  return Object.entries(record(value)).flatMap(([key, entry]): [string, string][] =>
    typeof entry === "string" ? [[key, entry]] : [],
  );
}

function specs(tables: readonly unknown[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [name, spec] of tables.flatMap(strings)) found.set(name, [...(found.get(name) ?? []), spec]);
  return found;
}

/** A workflow that is not YAML is left out: GitHub already rejects it, and doctor cannot say what it runs. */
function workflow(root: string, path: string): Workflow[] {
  const parsed = configFile(root, path, (text) => Bun.YAML.parse(text));
  return parsed.state === "parsed" ? [{ path, data: parsed.data }] : [];
}

function installedVersion(root: string): string | undefined {
  const installed = configFile(root, "node_modules/am-i-done/package.json", (text) => record(JSON.parse(text)));
  const version = installed.state === "parsed" ? installed.data["version"] : undefined;
  return typeof version === "string" ? version : undefined;
}

/** The root `am-i-done` entry: not a scoped lookalike, and not one resolved from git or a workspace. */
function lockedVersion(root: string): string | undefined {
  const lock = configFile(root, "bun.lock", (text) => record(Bun.JSONC.parse(text)));
  const entry = lock.state === "parsed" ? record(lock.data["packages"])["am-i-done"] : undefined;
  return Array.isArray(entry) ? LOCKED.exec(String(entry[0]))?.[1] : undefined;
}

function ownVersion(): string {
  const path = join(import.meta.dir, "..", "..", "package.json");
  return (JSON.parse(readFileSync(path, "utf8")) as { version: string }).version;
}
