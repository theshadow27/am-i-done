import { availableParallelism } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { findPass, gitIn, recordPass, stateKey } from "../cache.ts";
import { type Config, loadConfig } from "../config.ts";
import { detectContext } from "../context.ts";
import { consoleLogger, PLAIN, runOutput, styleFor } from "../log.ts";
import { type PlannedStage, type RunOptions, runStages } from "../runner.ts";
import { planStages } from "../stages/load.ts";
import { today } from "../today.ts";
import type { Context, Logger } from "../types.ts";

export const USAGE = `Usage: am-i-done [options]

Runs every stage of the project's definition of done, and says whether the work is finished.

  --pre-commit, --pre-push, --ci   Run that mode's stages (default: "ci" in CI, else "default")
  --mode <name>                    Run a mode by name
  --only <stage>                   Run one stage, by id or number
  --from <stage>                   Start at a stage, by id or number
  --serial                         One stage at a time, output live
  --cores <n>                      Core budget for running stages side by side
  --no-fail-fast                   Keep going after a failure
  --no-cache                       Run even if this exact state passed recently
  --list                           Show the stages this mode would run, in order
  -v, --verbose                    Show passing stages' output too
  -h, --help                       Show this help

Configuration: done.toml. Set up a project: am-i-done init`;

export interface Io {
  cwd: string;
  env: Record<string, string | undefined>;
  console: Logger;
  isTTY: boolean;
  /** Aborted on Ctrl-C. */
  interrupt?: AbortSignal;
}

const OPTIONS = {
  "pre-commit": { type: "boolean" },
  "pre-push": { type: "boolean" },
  ci: { type: "boolean" },
  mode: { type: "string" },
  only: { type: "string" },
  from: { type: "string" },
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
  const flagged = (["pre-commit", "pre-push", "ci"] as const).filter((m) => values[m]);
  const mode = values.mode ?? flagged[0] ?? (context === "ci" ? "ci" : "default");
  const { plan } = await planStages(config, mode);
  if (values.list) {
    io.console.info(listPlan(plan, mode));
    return 0;
  }
  const selected = select(plan, values.only, values.from);
  const whole = values.only === undefined && values.from === undefined && !values["no-cache"];
  const cache = whole ? localCache(config, context, mode, io.env) : undefined;
  const age = cache?.lastPass();
  if (age !== undefined) {
    io.console.info(`✅ Done: this exact state passed ${age} min ago (--no-cache runs it anyway)`);
    return 0;
  }
  const out = runOutput(context, join(config.root, config.run.out_dir), io.console);
  const report = await runStages(selected, {
    ...runOptions(config, values, io, context, mode),
    log: out.log,
    progress: out.progress,
  });
  if (report.success) cache?.record();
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
    env: stripEnv(io.env, config.run.strip_env),
    verbose: flags.verbose ?? false,
    failFast: !flags["no-fail-fast"],
    cores: flags.serial ? 1 : Number(flags.cores ?? (config.run.cores || availableParallelism())),
    rerun: config.run.rerun,
    stageTimeoutMs: config.run.timeout_seconds * 1000,
    deadlineMs: config.run.deadline_seconds * 1000,
    style: context === "ai" ? PLAIN : styleFor(io.env, io.isTTY),
    today: today(),
    invocation: "bun run am-i-done",
    ...(io.interrupt === undefined ? {} : { interrupt: io.interrupt }),
  };
}

/**
 * The local skip, when `[cache] skip` allows it here (never in CI). The state is keyed at the start;
 * a pass is recorded only if the state is the same at the end, so a run whose fixer changed the tree
 * is not recorded and the next run checks the fixed tree.
 */
function localCache(config: Config, context: Context, mode: string, env: Io["env"]) {
  if (!config.cache.skip || context === "ci") return undefined;
  const git = gitIn(config.root);
  const key = () => stateKey(config.root, git, { context, mode, env, today: today() });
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
    const stage = plan[at(only)] as PlannedStage;
    return [{ stage: stage.stage, deps: [] }];
  }
  if (from === undefined) return [...plan];
  const start = at(from);
  return plan
    .slice(start)
    .map((p) => ({ stage: p.stage, deps: p.deps.filter((d) => d >= start).map((d) => d - start) }));
}

export function listPlan(plan: readonly PlannedStage[], mode: string): string {
  const lines = plan.map(({ stage, deps }, i) => {
    const after = deps.length > 0 ? `  after ${deps.map((d) => plan[d]?.stage.id).join(", ")}` : "";
    return `${String(i + 1).padStart(3)}. ${stage.id.padEnd(20)} ${(stage.phase ?? "check").padEnd(7)} ${stage.description}${after}`;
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
  cwd(): string;
  once(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  exit(code: number): void;
}

/** Run `command` as a process: wire Ctrl-C to an abort, print a thrown error plainly, and exit with the code. */
export async function runCli(
  command: (argv: string[], io: Io) => Promise<number>,
  proc: CliProcess = process,
  console: Logger = consoleLogger,
): Promise<void> {
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  proc.once("SIGINT", stop);
  proc.once("SIGTERM", stop);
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
  proc.exit(interrupt.signal.aborted ? 130 : code);
}
