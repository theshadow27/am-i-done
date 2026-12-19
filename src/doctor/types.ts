/** Categories the human report groups by, in this order. */
export const DOCTOR_CATEGORIES = ["toolchain", "ci", "agents", "architecture"] as const;
export type DoctorCategory = (typeof DOCTOR_CATEGORIES)[number];

/** Priorities within a category, highest first. */
export const DOCTOR_PRIORITIES = ["high", "medium", "low"] as const;
export type DoctorPriority = (typeof DOCTOR_PRIORITIES)[number];

/** One recommendation. `detected` is the repo evidence, so a check stays silent when it does not apply. */
export interface DoctorFinding {
  id: string;
  category: DoctorCategory;
  priority: DoctorPriority;
  title: string;
  detected: string;
  why: string;
  how: string;
}

export interface TextFile {
  path: string;
  text: string;
}

/** A parsed package.json, with only the fields doctor reads. */
export interface PackageManifest {
  path: string;
  name?: string;
  packageManager?: string;
  workspaces?: unknown;
  scripts?: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
}

/**
 * What every check sees. Built once per scan so checks stay independent of the filesystem and of
 * each other: a new check reads this, and never the runner or the formatter.
 */
export interface DoctorSnapshot {
  root: string;
  files: readonly string[];
  manifests: readonly PackageManifest[];
  rootManifest: PackageManifest | undefined;
  packageJsonError: string | undefined;
  doneToml: string | undefined;
  doneTomlError: string | undefined;
  bunfig: string | undefined;
  /** Parsed `bunfig.toml`, or `undefined` when the file is missing or not TOML. */
  bunfigData: Record<string, unknown> | undefined;
  bunfigError: string | undefined;
  workflows: readonly TextFile[];
  agentFiles: readonly TextFile[];
  reviewFiles: readonly TextFile[];
  hookFiles: readonly TextFile[];
  sourceFileCount: number;
  testFileCount: number;
  hasTsconfig: boolean;
  biomeConfig: "biome.json" | "biome.jsonc" | undefined;
  hasEslint: boolean;
  hasPrettier: boolean;
  hasProjectRules: boolean;
  /** A types package or module that imports Zod and defines schemas. */
  sharedZodTypes: boolean;
  /** Installed `am-i-done` version from `node_modules` or the lockfile, when present. */
  resolvedAmIDone: string | undefined;
  /** This package's version, for upgrade recommendations. */
  packageVersion: string;
}

/** One independent scan. Returns findings only when the snapshot shows the pattern it looks for. */
export interface DoctorCheck {
  id: string;
  category: DoctorCategory;
  run(snapshot: DoctorSnapshot): DoctorFinding[];
}

export interface DoctorReport {
  root: string;
  findings: DoctorFinding[];
  checks: string[];
}
