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
    workflows: files.filter((file) => WORKFLOW.test(file)).map((file) => workflow(root, file)),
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

function configFile<T>(root: string, path: string, parse: (text: string) => T): ConfigFile<T> {
  const full = join(root, path);
  if (!existsSync(full)) return { state: "missing" };
  try {
    // The read is inside too: a directory of this name is a finding, not a scan that could not run.
    return { state: "parsed", data: parse(readFileSync(full, "utf8")) };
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

function workflow(root: string, path: string): Workflow {
  const text = configFile(root, path, (content) => content);
  const data = configFile(root, path, (content) => Bun.YAML.parse(content));
  return {
    path,
    text: text.state === "parsed" ? text.data : "",
    data: data.state === "parsed" ? data.data : undefined,
  };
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
