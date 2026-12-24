import type { TestClass } from "./test-classes.js";
import type { WarnUntil } from "./waivers.js";

/** Where the run is happening. Picks per-context stage behaviour (`ci`/`ai`/`sh` filters) and the log shape. */
export type Context = "ci" | "ai" | "sh";

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/** What a stage's command receives. */
export interface StageOptions {
  args: string[];
  env: Record<string, string | undefined>;
  logger: Logger;
  /** The project root: the directory holding `done.toml`. */
  root: string;
  /**
   * Aborted when the stage should stop. A function stage runs in a process of its own, which its
   * deadline ends outright, so there this never fires; pass it on to what the stage starts anyway.
   */
  signal: AbortSignal;
  context: Context;
  mode: string;
  /**
   * The index git makes the commit from (absolute), when a git hook started this run. For `git commit -a`,
   * `-p` and `-- <path>` it is not the repository's own, so a stage that checks what is being committed gives
   * it to the git commands it runs, as `GIT_INDEX_FILE`. It is in no stage's `env`: a spec's git must not see it.
   *
   * Absent when the commit is in another repository than the project, where a hook may go on into a submodule. The
   * one case that cannot be told apart is an index someone keeps outside any repository (`GIT_INDEX_FILE=… git
   * commit`): it is taken for the project's.
   */
  indexFile?: string | undefined;
  /**
   * The test classes this run includes: those its mode runs, less any `--skip` names. `--only` and
   * `--from` do not narrow it. Absent when done.toml configures none.
   */
  testClasses?: readonly TestClass[] | undefined;
  verbose: boolean;
  /**
   * The output rules the runner applies once the stage returns. A stage that records a pass of its
   * own (a cache) must apply them first, or a run they fail is remembered as a pass.
   */
  failOnOutput: readonly OutputRule[];
}

export interface StageResult {
  success: boolean;
  error?: string;
  /** Printed even when the stage passes, and repeated at the end of the run. */
  warnings?: string[];
  /** The stage's own output, shown on failure (or under `--verbose`) and checked by `failOnOutput`. */
  output?: string;
}

/**
 * A stage written as a function. `true` means it passed, `false` that it failed. It runs in a `bun`
 * process of its own, so a deadline can end it and a `process.exit` in it ends only it.
 */
export type StageFunction = (options: StageOptions) => Promise<StageResult | boolean>;

/**
 * Per-context override. `false` skips the stage in that context; a function may rewrite the options
 * (append an argument, say) or return `false` to skip.
 */
export type ContextFilter = boolean | ((options: StageOptions) => StageOptions | boolean);

/** Output that fails a stage even when it exits 0. */
export interface OutputRule {
  pattern: RegExp;
  /** One sentence: what the match means and how to fix it. */
  why: string;
}

/**
 * Coarse order. Every stage of a phase waits for every stage of the phases before it; within a
 * phase, stages run side by side unless `after`/`before` or a `writes` conflict orders them.
 */
export const PHASES = ["setup", "check", "test", "report"] as const;
export type Phase = (typeof PHASES)[number];

export interface Stage {
  /** Stable kebab-case id: what `--only`, `after`, `before` and `[stages] skip` name. */
  id: string;
  description: string;
  /** The argv, run without a shell; a string is split on whitespace. Or a {@link StageFunction}. */
  command: string | readonly string[] | StageFunction;
  /** Default `"check"`. */
  phase?: Phase;
  /** Modes this stage runs in. Absent: every mode. */
  modes?: readonly string[];
  /** Stages in the same phase that must pass first. */
  after?: readonly string[];
  /** Stages in the same phase that must wait for this one. */
  before?: readonly string[];
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
  ci?: ContextFilter;
  ai?: ContextFilter;
  sh?: ContextFilter;
  /**
   * Capability probe, e.g. "is there a biome.json": `true`, or why not (`"no biome.json"`), which
   * leaves the stage out of the run and is printed at its start.
   */
  enabled?: (root: string) => true | string | Promise<true | string>;
  /** Cores the stage keeps busy. `"max"` takes the whole budget. Default 1. */
  cores?: number | "max";
  /** Paths (or `"*"`, the source tree) read. Default `["*"]`. */
  reads?: readonly string[];
  /** Paths (or `"*"`) written. Default none. A fixer (`lint --write`) must declare `["*"]`. */
  writes?: readonly string[];
  /** Wall-clock limit for this stage, in ms. Default `[run] timeout_seconds`. */
  timeoutMs?: number;
  failOnOutput?: readonly OutputRule[];
  onFailure?: string | readonly string[];
  /**
   * Until `date` a failure is reported as a warning; from that day on it fails the run. The only way
   * to land a stage that does not block yet. At most 90 days away, with a reason citing an issue.
   */
  warnUntil?: WarnUntil;
}
