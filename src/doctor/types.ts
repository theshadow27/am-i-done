import type { Config } from "../config.js";

/** Categories the human report groups by, in this order. */
export const DOCTOR_CATEGORIES = ["toolchain", "ci", "tests", "agents"] as const;
export type DoctorCategory = (typeof DOCTOR_CATEGORIES)[number];

/** Priorities within a category, highest first. */
export const DOCTOR_PRIORITIES = ["high", "medium", "low"] as const;
export type DoctorPriority = (typeof DOCTOR_PRIORITIES)[number];

/** What a check has to say when it applies. */
export interface DoctorAdvice {
  priority: DoctorPriority;
  title: string;
  /** The evidence in this repository. */
  detected: string;
  /** The failure it prevents. */
  why: string;
  /** What to run or paste. */
  how: string;
}

/** Advice, with the id and category of the check that gave it. */
export interface DoctorFinding extends DoctorAdvice {
  id: string;
  category: DoctorCategory;
}

/** A configuration file at the root: absent, unusable, or parsed. */
export type ConfigFile<T> = { state: "missing" } | { state: "invalid"; error: string } | { state: "parsed"; data: T };

/** A parsed package.json, with only the fields doctor reads. */
export interface PackageManifest {
  name: string | undefined;
  packageManager: string | undefined;
  /** A map, so a script called `constructor` is not looked up on `Object.prototype`. */
  scripts: ReadonlyMap<string, string>;
  /** The dependency tables, merged by package name: every spec the file gives for it. */
  dependencies: ReadonlyMap<string, readonly string[]>;
  /** `overrides` and `resolutions`, which replace what the dependency tables ask for. */
  overrides: ReadonlyMap<string, readonly string[]>;
}

/** One `.github/workflows` file. */
export interface Workflow {
  path: string;
  text: string;
  /** `text` parsed, or `undefined` when it is not YAML. */
  data: unknown;
}

/**
 * What every check sees. Built once per scan, so a check never touches the filesystem and never
 * depends on another check.
 */
export interface DoctorSnapshot {
  root: string;
  /** The project's files, without those under fixtures, samples, examples or templates. */
  files: readonly string[];
  /** Those of `files` that `bun test` runs. */
  testFiles: readonly string[];
  /** Scripts in `files` that are not test files. */
  sourceFiles: readonly string[];
  packageJson: ConfigFile<PackageManifest>;
  doneToml: ConfigFile<Config>;
  bunfig: ConfigFile<Record<string, unknown>>;
  workflows: readonly Workflow[];
  /** `am-i-done` in node_modules, when it is there. */
  installedVersion: string | undefined;
  /** `am-i-done` in bun.lock, when it resolves to a published version. */
  lockedVersion: string | undefined;
  /** The release doctor itself is from, which upgrades are measured against. */
  packageVersion: string;
}

/** One independent scan. Returns `undefined` unless the snapshot shows what it looks for. */
export interface DoctorCheck {
  id: string;
  category: DoctorCategory;
  run(snapshot: DoctorSnapshot): DoctorAdvice | undefined;
}

export interface DoctorReport {
  root: string;
  findings: DoctorFinding[];
  checks: string[];
}
