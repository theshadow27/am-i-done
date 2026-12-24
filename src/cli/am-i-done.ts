import { availableParallelism } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { findPass, recordPass, stateKey } from "../cache.js";
import { type Config, loadConfig } from "../config.js";
import { detectContext } from "../context.js";
import { gitIn, hookIndex } from "../fingerprint.js";
import { consoleLogger, PLAIN, runOutput, styleFor } from "../log.js";
import { type PlannedStage, type RunOptions, runStages } from "../runner.js";
import { BUILTIN_DIR, planStages } from "../stages/load.js";
import { configuredClasses } from "../test-classes.js";
import { today } from "../today.js";
import type { Context, Logger } from "../types.js";

export const USAGE = `Usage: am-i-done [options]

Runs every stage of the project's definition of done, and says whether the work is finished.

  --pre-commit, --pre-push, --ci   Run that mode's stages (default: "ci" in CI, else "default")
  --mode <name>                    Run a mode by name
  --only <stage>                   Run one stage, by id or number
  --from <stage>                   Start at a stage, by id or number
  --skip <stage>                   Leave a stage out of this run (repeatable); the run is not a full one
  --serial                         One stage at a time, output live
  --cores <n>                      Core budget for running stages side by side
  --no-fail-fast                   Keep going after a failure
  --no-cache                       Run even if this exact state passed recently
  --list                           Show the stages this mode would run, in order
  -v, --verbose                    Show passing stages' output too
  -h, --help                       Show this help

Configuration: done.toml. Set up a project: am-i-done init. May a pull request merge: am-i-done review-status`;

export interface Io {
  cwd: string;
  env: Record<string, string | undefined>;
  console: Logger;
  isTTY: boolean;
  /** Aborted on Ctrl-C. */
  interrupt?: AbortSignal;
}

/** Modes the flags and hooks use, valid whether or not a stage names them. */
const BUILT_IN_MODES = ["default", "pre-commit", "pre-push", "ci"];

const OPTIONS = {
  "pre-commit": { type: "boolean" },
  "pre-push": { type: "boolean" },
  ci: { type: "boolean" },
  mode: { type: "string" },
  only: { type: "string" },
  from: { type: "string" },
  skip: { type: "string", multiple: true },
  serial: { type: "boolean" },
  cores: { type: "string" },
  "no-fail-fast": { type: "boolean" },
  "no-cache": { type: "boolean" },
  list: { type: "boolean" },
  verbose: { type: "boolean", short: "v" },
  help: { type: "boolean", short: "h" },
} as const;

type Flags = ReturnType<typeof parseArgs<{ args: string[]; strict: true; options: typeof OPTIONS }>>["values"];

/** The am-i-done command. Returns the exit code. */
export async function amIDone(argv: string[], io: Io): Promise<number> {
  const { values } = parseArgs({ args: argv, strict: true, options: OPTIONS });
  if (values.help) {
    io.console.info(USAGE);
    return 0;
  }
  const config = await loadConfig(io.cwd);
  const context = detectContext(io.env);
  const named = [
    ...(["pre-commit", "pre-push", "ci"] as const).filter((m) => values[m]),
    ...(values.mode ? [values.mode] : []),
  ];
  if (named.length > 1) throw new Error(`one mode at a time: ${named.join(", ")}`);
  const mode = named[0] ?? (context === "ci" ? "ci" : "default");
  const requested = values.only ?? values.from;
  const { plan, all, absent } = await planStages(config, mode, BUILTIN_DIR, requested);
  const modes = new Set([...BUILT_IN_MODES, ...all.flatMap((s) => s.modes ?? [])]);
  if (!modes.has(mode)) throw new Error(`no stage declares mode "${mode}". Modes: ${[...modes].sort().join(", ")}`);
  for (const { id, why } of absent) io.console.info(`left out: ${id} (${why})`);
  if (values.list) {
    io.console.info(listPlan(plan, mode));
    return 0;
  }
  const skipped = values.skip ?? [];
  const selected = without(select(plan, values.only, values.from), skipped);
  const whole = wholeRun(values);
  const indexFile = hookIndex(config.root, io.env);
  const cache = whole ? localCache(config, context, mode, io.env, indexFile) : undefined;
  const age = cache?.lastPass();
  if (age !== undefined) {
    io.console.info(`✅ Done: this exact state passed ${age} min ago (--no-cache runs it anyway)`);
    return 0;
  }
  const out = runOutput(context, join(config.root, config.run.out_dir), io.console);
  const classes = configuredClasses(config.tests);
  const inRun = (id: string) => plan.some((p) => p.stage.id === id) && !skipped.includes(id);
  const report = await runStages(selected, {
    ...runOptions(config, values, io, context, mode),
    ...(classes.length > 0 ? { testClasses: classes.filter(inRun) } : {}),
    indexFile,
    log: out.log,
    progress: out.progress,
  });
  if (report.success) cache?.record();
  if (skipped.length > 0) io.console.warn(`⚠ not a full run: --skip left out ${skipped.join(", ")}`);
  const kept = out.finish(report.success);
  if (kept !== undefined) io.console.error(`Full log: ${kept}`);
  return report.success ? 0 : 1;
}

function runOptions(
  config: Config,
  flags: Flags,
  io: Io,
  context: Context,
  mode: string,
): Omit<RunOptions, "log" | "progress"> {
  return {
    root: config.root,
    mode,
    context,
    env: {
      ...stripEnv(io.env, config.run.strip_env),
      // What a stage needs to tell this run from another, and a whole run from a part of one.
      AM_I_DONE_RUN_ID: crypto.randomUUID(),
      AM_I_DONE_WHOLE: everyStage(flags) ? "1" : "0",
    },
    verbose: flags.verbose ?? false,
    failFast: !flags["no-fail-fast"],
    cores: flags.serial ? 1 : (coresFlag(flags.cores) ?? (config.run.cores || availableParallelism())),
    rerun: config.run.rerun,
    stageTimeoutMs: config.run.timeout_seconds * 1000,
    deadlineMs: config.run.deadline_seconds * 1000,
    style: context === "ai" ? PLAIN : styleFor(io.env, io.isTTY),
    today: today(),
    invocation: "bun run am-i-done",
    ...(io.interrupt === undefined ? {} : { interrupt: io.interrupt }),
  };
}

/** `--cores`: a positive whole number. */
function coresFlag(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--cores takes a whole number of cores, not "${value}"`);
  return n;
}

/**
 * The local skip, when `[cache] skip` allows it here (never in CI). The state is keyed at the start;
 * a pass is recorded only if the state is the same at the end, so a run whose fixer changed the tree
 * is not recorded and the next run checks the fixed tree.
 */
function localCache(config: Config, context: Context, mode: string, env: Io["env"], index: string | undefined) {
  if (!config.cache.skip || context === "ci") return undefined;
  const git = gitIn(config.root);
  const key = () => stateKey(config.root, git, { context, mode, env, today: today(), index });
  const start = key();
  if (start === undefined) return undefined;
  return {
    lastPass: () => findPass(git, start, new Date(), config.cache.max_age_minutes * 60_000),
    record: () => {
      if (key() === start) recordPass(git, start, new Date());
    },
  };
}

/** The plan narrowed by `--only` or `--from`, with dependencies outside it dropped. */
export function select(plan: readonly PlannedStage[], only?: string, from?: string): PlannedStage[] {
  const at = (key: string) => {
    const n = Number(key);
    const i = Number.isInteger(n) && n >= 1 && n <= plan.length ? n - 1 : plan.findIndex((p) => p.stage.id === key);
    if (i === -1) throw new Error(`no stage "${key}" in this mode. Stages: ${plan.map((p) => p.stage.id).join(", ")}`);
    return i;
  };
  if (only !== undefined) {
    return [{ ...(plan[at(only)] as PlannedStage), deps: [] }];
  }
  if (from === undefined) return [...plan];
  const start = at(from);
  return plan.slice(start).map((p) => ({ ...p, deps: p.deps.filter((d) => d >= start).map((d) => d - start) }));
}

/** A run of every stage this mode has. */
const everyStage = (values: Flags): boolean =>
  values.only === undefined && values.from === undefined && (values.skip ?? []).length === 0;

/** A run that may use or record the local skip: every stage, and the cache not refused. */
const wholeRun = (values: Flags): boolean => everyStage(values) && !values["no-cache"];

/**
 * The plan without `ids`, for a run that cannot do some stages here (one that needs data this
 * machine lacks). A stage that waited on a skipped one no longer waits. It never counts as a full
 * run: nothing is cached, and the run says what it left out.
 */
export function without(plan: readonly PlannedStage[], ids: readonly string[]): PlannedStage[] {
  const unknown = ids.filter((id) => !plan.some((p) => p.stage.id === id));
  if (unknown.length > 0)
    throw new Error(
      `--skip: no stage ${unknown.map((id) => `"${id}"`).join(", ")} in this run. Stages: ${plan.map((p) => p.stage.id).join(", ")}`,
    );
  const kept = plan.flatMap((p, i) => (ids.includes(p.stage.id) ? [] : [i]));
  return kept.map((i) => {
    const p = plan[i] as PlannedStage;
    return { ...p, deps: p.deps.flatMap((d) => (kept.includes(d) ? [kept.indexOf(d)] : [])) };
  });
}

export function listPlan(plan: readonly PlannedStage[], mode: string): string {
  const lines = plan.map(({ stage, deps }, i) => {
    const after = deps.length > 0 ? `  after ${deps.map((d) => plan[d]?.stage.id).join(", ")}` : "";
    // `--list --ci` is read far from CI, so what it says does not depend on where it runs.
    const out = (["ci", "sh", "ai"] as const).filter((context) => stage[context] === false);
    const skipped = out.length > 0 ? `  skipped in ${out.join(", ")}` : "";
    return `${String(i + 1).padStart(3)}. ${stage.id.padEnd(20)} ${(stage.phase ?? "check").padEnd(7)} ${stage.description}${after}${skipped}`;
  });
  return [`Mode "${mode}":`, ...lines].join("\n");
}

/** `env` without the variables `patterns` name; a trailing `*` matches a prefix. */
export function stripEnv(
  env: Record<string, string | undefined>,
  patterns: readonly string[],
): Record<string, string | undefined> {
  const stripped = (name: string) =>
    patterns.some((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p));
  return Object.fromEntries(Object.entries(env).filter(([name]) => !stripped(name)));
}

/** What {@link runCli} needs of the process, so a spec can stand in for it. */
export interface CliProcess {
  argv: string[];
  env: Record<string, string | undefined>;
  stdout: { isTTY?: boolean };
  exitCode?: number | string | null | undefined;
  cwd(): string;
  on(event: "SIGINT" | "SIGTERM" | "SIGHUP" | "exit", listener: () => void): unknown;
  exit(code: number): void;
}

/**
 * Run `command` as a process: print a thrown error plainly and exit with the code.
 *
 * Stage and rule modules load in this process, and any of them can call `process.exit(0)`; an exit
 * before the command has returned is therefore a failure, whatever code it asked for. The first
 * Ctrl-C (or SIGTERM, or a closed terminal's SIGHUP) aborts the run, which ends its stages; a second
 * exits at once, and the watchdog in `spawn.ts` ends whatever is still running.
 */
export async function runCli(
  command: (argv: string[], io: Io) => Promise<number>,
  proc: CliProcess = process,
  console: Logger = consoleLogger,
): Promise<void> {
  let finished = false;
  proc.on("exit", () => {
    if (finished) return;
    console.error("exited before the run finished (something called process.exit): not done");
    proc.exitCode = 1;
  });
  const interrupt = new AbortController();
  const stop = () => (interrupt.signal.aborted ? proc.exit(130) : interrupt.abort());
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) proc.on(signal, stop);
  let code: number;
  try {
    const io = {
      cwd: proc.cwd(),
      env: proc.env,
      console,
      isTTY: proc.stdout.isTTY === true,
      interrupt: interrupt.signal,
    };
    code = await command(proc.argv.slice(2), io);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    code = 2;
  }
  finished = true;
  proc.exit(interrupt.signal.aborted ? 130 : code);
}
