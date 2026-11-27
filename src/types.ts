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
  /** Aborted when the stage's deadline or the run's deadline passes, or the run is interrupted. */
  signal: AbortSignal;
  context: Context;
  mode: string;
  verbose: boolean;
}

export interface StageResult {
  success: boolean;
  error?: string;
  /** Printed even when the stage passes, and repeated at the end of the run. */
  warnings?: string[];
  /** The stage's own output, shown on failure (or under `--verbose`) and checked by `failOnOutput`. */
  output?: string;
}

/** An in-process stage. `undefined` (or `true`) means it passed; `false` means it failed. */
export type StageFunction = (options: StageOptions) => Promise<StageResult | boolean | undefined>;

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
  /** A string is split on whitespace and run without a shell; an array is the argv itself. */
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
  /** Capability probe, e.g. "is there a biome.json". `false` leaves the stage out of the run. */
  enabled?: (root: string) => boolean | Promise<boolean>;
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
   * ISO date. Until then a failure is reported as a warning; from that day on it fails the run.
   * The only way to land a stage that does not block yet.
   */
  warnUntil?: string;
}
