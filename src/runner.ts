import { existsSync, readFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";

import { bufferedLogger, formatDuration, type Style } from "./log.js";
import { describeFindings, scanOutput } from "./output-guard.js";
import { schedule } from "./scheduler.js";
import { endAll, spawnCaptured } from "./spawn.js";
import { stageArgv } from "./stage-process.js";
import { tmpDir } from "./tmp.js";
import type { Context, Logger, Stage, StageOptions, StageResult } from "./types.js";

export type Rerun = "diagnose" | "off" | "pass";
/** `warn`: failed, but its `warnUntil` date has not come. `blocked`: never started. */
export type Status = "pass" | "warn" | "fail" | "skipped" | "blocked";

export interface PlannedStage {
  stage: Stage;
  /** Indexes, into the plan, of the stages that must pass first. */
  deps: readonly number[];
  /** The module the stage came from: where a function stage's process finds it. */
  module?: string;
}

export interface RunOptions {
  root: string;
  mode: string;
  /** See {@link StageOptions.testClasses}. */
  testClasses?: StageOptions["testClasses"];
  /** See {@link StageOptions.indexFile}. */
  indexFile?: StageOptions["indexFile"];
  context: Context;
  /** The environment every stage starts from (already stripped). */
  env: Record<string, string | undefined>;
  verbose: boolean;
  failFast: boolean;
  /** Core budget. 1 runs stages one at a time, with live output. */
  cores: number;
  rerun: Rerun;
  /** Default per-stage limit in ms; 0 for none. */
  stageTimeoutMs: number;
  /** Whole-run limit in ms; 0 for none. */
  deadlineMs: number;
  log: Logger;
  progress: (line: string) => void;
  style: Style;
  /** Today, `YYYY-MM-DD`, for `warnUntil`. */
  today: string;
  /** How a person reruns this, for the hints: `bun run am-i-done`. */
  invocation: string;
  /** Aborting it ends the run (Ctrl-C). */
  interrupt?: AbortSignal;
}

export interface StageOutcome {
  id: string;
  status: Status;
  durationMs: number;
  warnings: string[];
  reason?: string;
}

export interface RunReport {
  success: boolean;
  outcomes: StageOutcome[];
  durationMs: number;
  /** The run's own deadline ended it. */
  timedOut: boolean;
  /** Ctrl-C (or a signal) ended it. */
  interrupted: boolean;
}

/** One execution of a stage's command. `final`: running it again cannot change the answer. */
interface Attempt {
  success: boolean;
  output: string;
  reason?: string;
  warnings: string[];
  final: boolean;
}

/** Lines worth repeating under a failure, so the cause is not lost in a long log. */
const FAILURE_SIGNALS = [
  /^\s*\(fail\) /,
  /^\s*[1-9]\d* fail\s*$/,
  /^\s*error(\[\w+\])?:/i,
  /\berror TS\d+/,
  /^<error /,
  /^\s*[✗×] /,
];
const MAX_SIGNALS = 30;

export async function runStages(plan: readonly PlannedStage[], options: RunOptions): Promise<RunReport> {
  const started = performance.now();
  const run = new AbortController();
  const deadline =
    options.deadlineMs > 0
      ? setTimeout(
          () => run.abort(`the run's ${formatDuration(options.deadlineMs)} deadline passed`),
          options.deadlineMs,
        )
      : undefined;
  // However the run ends early, every process group it started ends with it.
  let ending: Promise<number[]> | undefined;
  run.signal.addEventListener("abort", () => (ending = endAll()), { once: true });
  const onInterrupt = () => run.abort("interrupted");
  if (options.interrupt?.aborted) onInterrupt();
  options.interrupt?.addEventListener("abort", onInterrupt, { once: true });

  const outcomes: Array<StageOutcome | undefined> = plan.map(() => undefined);
  const budget = Math.max(1, options.cores);
  const tasks = plan.map(({ stage, deps }) => ({
    deps,
    reads: stage.reads ?? ["*"],
    writes: stage.writes ?? [],
    cores: stage.cores ?? 1,
  }));

  try {
    await schedule(
      tasks,
      budget,
      async (i) => {
        // Side by side, each stage's log is held and printed whole when it ends, so none interleave.
        const held = budget > 1 ? bufferedLogger(options.log) : undefined;
        try {
          const planned = plan[i] as PlannedStage;
          const outcome = await runStage(planned, i + 1, plan.length, run.signal, held ?? options.log, options);
          outcomes[i] = outcome;
          return outcome.status !== "fail";
        } finally {
          held?.flush();
        }
      },
      { failFast: options.failFast, signal: run.signal },
    );
  } finally {
    clearTimeout(deadline);
    options.interrupt?.removeEventListener("abort", onInterrupt);
    ending ??= endAll();
  }
  for (const pid of await ending) options.log.error(`process group ${pid} survived SIGKILL`);

  const final = plan.map(
    ({ stage }, i): StageOutcome => outcomes[i] ?? { id: stage.id, status: "blocked", durationMs: 0, warnings: [] },
  );
  const report: RunReport = {
    success: final.every((o) => o.status !== "fail" && o.status !== "blocked"),
    outcomes: final,
    durationMs: performance.now() - started,
    timedOut: run.signal.aborted && run.signal.reason !== "interrupted",
    interrupted: run.signal.reason === "interrupted",
  };
  summarize(report, options);
  return report;
}

async function runStage(
  { stage, module }: PlannedStage,
  n: number,
  total: number,
  runSignal: AbortSignal,
  log: Logger,
  options: RunOptions,
): Promise<StageOutcome> {
  const { style } = options;
  const begun = performance.now();
  log.info(`\n${style.bold(`[${n}/${total}] ${stage.id}`)} ${style.dim(stage.description)}`);
  const opts = applyFilter(stage, baseOptions(stage, runSignal, log, options), options.context);
  if (opts === undefined) {
    log.info(style.dim(`  skipped in ${options.context}`));
    return { id: stage.id, status: "skipped", durationMs: 0, warnings: [] };
  }
  // After the filter: the argv shown is the one that runs in this context.
  if (typeof stage.command !== "function") log.info(style.dim(`  $ ${argvOf(stage.command, opts.args).join(" ")}`));

  const timeoutMs = stage.timeoutMs ?? options.stageTimeoutMs;
  const attempt = () => execute(stage, module, opts, limit(runSignal, timeoutMs));
  const first = await attempt();
  const { success, warnings } = await rerunIfAllowed(stage.id, first, attempt, options);

  const durationMs = performance.now() - begun;
  const blocking = stage.warnUntil === undefined || options.today >= stage.warnUntil.date;
  const status: Status = success ? "pass" : blocking ? "fail" : "warn";
  if (status === "warn")
    warnings.push(`${stage.id} failed, but does not block until ${stage.warnUntil?.date}: ${stage.warnUntil?.reason}`);
  for (const warning of warnings) log.warn(style.yellow(`  ⚠ ${warning}`));

  const time = formatDuration(durationMs);
  options.progress(`[${n}/${total}] ${success ? "✓" : "✗"} ${stage.id} (${time})`);
  if (success) {
    if (options.verbose && first.output.trim()) log.info(first.output.trimEnd());
    log.info(style.green(`  ✓ ${stage.id} (${time})`));
    return { id: stage.id, status, durationMs, warnings };
  }
  reportFailure(stage, first, time, log, options);
  return {
    id: stage.id,
    status,
    durationMs,
    warnings,
    ...(first.reason === undefined ? {} : { reason: first.reason }),
  };
}

/**
 * Apply the rerun policy to a first attempt. A failure that cannot change on a second run (a
 * timeout, a guarded output, a command that would not start) is never run again, nor is anything
 * in CI under `diagnose`, where a second full run costs more than it tells.
 */
async function rerunIfAllowed(
  id: string,
  first: Attempt,
  again: () => Promise<Attempt>,
  { rerun, context }: Pick<RunOptions, "rerun" | "context">,
): Promise<{ success: boolean; warnings: string[] }> {
  const warnings = [...first.warnings];
  if (first.success || first.final || rerun === "off" || (rerun === "diagnose" && context === "ci")) {
    return { success: first.success, warnings };
  }
  const second = await again();
  warnings.push(
    second.success
      ? `${id} failed, then passed when run again: the failure is not deterministic`
      : `${id} failed again when run a second time`,
  );
  return { success: second.success && rerun === "pass", warnings };
}

function reportFailure(stage: Stage, attempt: Attempt, time: string, log: Logger, options: RunOptions): void {
  const { style } = options;
  if (attempt.output.trim()) log.info(attempt.output.trimEnd());
  log.error(style.red(`  ✗ ${stage.id} failed (${time})${attempt.reason === undefined ? "" : `: ${attempt.reason}`}`));
  const signals = attempt.output
    .split("\n")
    .filter((line) => FAILURE_SIGNALS.some((re) => re.test(Bun.stripANSI(line))));
  if (signals.length > 0) {
    log.error(style.red("  ── failure lines ──"));
    for (const line of signals.slice(0, MAX_SIGNALS)) log.error(`  ${line}`);
    if (signals.length > MAX_SIGNALS) log.error(style.dim(`  … and ${signals.length - MAX_SIGNALS} more`));
  }
  const hints = typeof stage.onFailure === "string" ? [stage.onFailure] : (stage.onFailure ?? []);
  for (const hint of hints) log.error(style.cyan(`  → ${hint}`));
  log.error(style.dim(`  host load ${loadavg()[0]?.toFixed(1)} on ${availableParallelism()} cores`));
  log.error(style.cyan(`  ↻ ${options.invocation} --only ${stage.id}   (or --from ${stage.id})`));
}

function summarize(report: RunReport, options: RunOptions): void {
  const { log, style } = options;
  const mark: Record<Status, string> = {
    pass: style.green("✓"),
    warn: style.yellow("⚠"),
    fail: style.red("✗"),
    skipped: style.dim("-"),
    blocked: style.dim("·"),
  };
  log.info("");
  for (const o of report.outcomes) {
    log.info(
      `  ${mark[o.status]} ${o.id.padEnd(24)} ${style.dim(o.status === "blocked" ? "not run" : formatDuration(o.durationMs))}`,
    );
  }
  const warnings = report.outcomes.flatMap((o) => o.warnings);
  for (const warning of warnings) log.warn(style.yellow(`⚠ ${warning}`));
  const time = formatDuration(report.durationMs);
  if (report.success) {
    log.info(style.bold(style.green(`✅ Done (${time})`)));
    options.progress(`✅ Done (${time})`);
    return;
  }
  const failed = report.outcomes.filter((o) => o.status === "fail").map((o) => o.id);
  const why = report.timedOut
    ? "the run hit its deadline"
    : report.interrupted
      ? "interrupted"
      : failed.length > 0
        ? failed.join(", ")
        : "stopped before every stage ran";
  const line = `❌ Not done: ${why} (${time})`;
  log.error(style.bold(style.red(line)));
}

function baseOptions(stage: Stage, signal: AbortSignal, logger: Logger, options: RunOptions): StageOptions {
  return {
    args: [...(stage.args ?? [])],
    env: { ...options.env, ...stage.env },
    logger,
    root: options.root,
    signal,
    context: options.context,
    mode: options.mode,
    indexFile: options.indexFile,
    testClasses: options.testClasses,
    verbose: options.verbose,
    failOnOutput: stage.failOnOutput ?? [],
  };
}

/** A stage's options in this context, or `undefined` when the stage sits this context out. */
export function applyFilter(stage: Stage, base: StageOptions, context: Context): StageOptions | undefined {
  const filter = stage[context];
  if (filter === undefined || filter === true) return base;
  if (filter === false) return undefined;
  const result = filter(base);
  if (result === true) return base;
  return result === false ? undefined : result;
}

/** `bun test --bail` → `["bun", "test", "--bail"]`; no shell, no quoting. */
export function argvOf(command: string | readonly string[], args: readonly string[] = []): string[] {
  const argv = typeof command === "string" ? command.trim().split(/\s+/) : [...command];
  return [...argv, ...args];
}

/** What ends one attempt: the run's signal, or the stage's own timeout; and which it was. */
interface Limit {
  signal: AbortSignal;
  why(): string;
}

/** The run's signal, also aborted after `ms` (0: never). Adds no listener to the run's signal. */
function limit(run: AbortSignal, ms: number): Limit {
  const signal = ms <= 0 ? run : AbortSignal.any([run, AbortSignal.timeout(ms)]);
  return { signal, why: () => (run.aborted ? String(run.reason) : `timed out after ${formatDuration(ms)}`) };
}

async function execute(
  stage: Stage,
  module: string | undefined,
  options: StageOptions,
  bound: Limit,
): Promise<Attempt> {
  // A stage already waiting when the run ended must not start: it would run unwatched.
  if (bound.signal.aborted) return { success: false, output: "", reason: bound.why(), warnings: [], final: true };
  const attempt =
    typeof stage.command === "function"
      ? await executeFunction(stage.id, module, options, bound)
      : await executeCommand(stage.id, argvOf(stage.command, options.args), options, bound);
  if (!attempt.success || stage.failOnOutput === undefined) return attempt;
  const findings = scanOutput(attempt.output, stage.failOnOutput);
  if (findings.length === 0) return attempt;
  return { ...attempt, success: false, final: true, reason: describeFindings(findings) };
}

async function executeCommand(id: string, argv: string[], options: StageOptions, bound: Limit): Promise<Attempt> {
  const r = await spawnCaptured(argv, { cwd: options.root, env: options.env, signal: bound.signal });
  const { output } = r;
  const warnings = r.leftovers ? [`${id} left processes running when it exited; they were ended`] : [];
  if (r.error !== undefined)
    return { success: false, output, reason: `could not start: ${r.error}`, warnings, final: true };
  if (r.aborted) return { success: false, output, reason: bound.why(), warnings, final: true };
  if (r.code === 0) return { success: true, output, warnings, final: false };
  const reason = r.code === null ? `killed by ${r.signal}` : `exit code ${r.code}`;
  return { success: false, output, reason, warnings, final: false };
}

/**
 * Run a function stage in its own process (see `stage-process.ts`), so its deadline ends it like a
 * command. Its log is that process's output: shown when it fails, or under `--verbose`.
 */
async function executeFunction(
  id: string,
  module: string | undefined,
  options: StageOptions,
  bound: Limit,
): Promise<Attempt> {
  if (module === undefined) {
    const reason = "a function stage must be the default export of a *.stage.ts module";
    return { success: false, output: "", reason, warnings: [], final: true };
  }
  using dir = tmpDir("stage-");
  const resultPath = dir.join("result.json");
  const { args, root, context, mode, indexFile, testClasses, verbose } = options;
  const argv = stageArgv({
    ...{ module, id, args, root, context, mode, indexFile, testClasses, verbose },
    result: resultPath,
  });
  const ran = await executeCommand(id, argv, options, bound);
  // Awaited so the `using` above stays alive: the rule cannot see that these values are not thenable.
  if (ran.final) return await ran;
  if (!existsSync(resultPath)) {
    const reason = `exited (${ran.reason ?? "exit code 0"}) without returning a result`;
    return await { ...ran, success: false, reason };
  }
  const result = JSON.parse(readFileSync(resultPath, "utf8")) as StageResult;
  return await {
    success: result.success,
    output: [ran.output.trimEnd(), result.output ?? ""].filter(Boolean).join("\n"),
    warnings: [...ran.warnings, ...(result.warnings ?? [])],
    final: false,
    ...(result.error === undefined ? {} : { reason: result.error }),
  };
}
