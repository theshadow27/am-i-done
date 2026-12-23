import { writeFileSync } from "node:fs";

import { consoleLogger } from "./log.js";
import type { Context, Logger, Stage, StageOptions, StageResult } from "./types.js";

/**
 * Where a function stage runs: a `bun` process of its own, started by the runner like any command.
 *
 * A function cannot be stopped from inside the thread it blocks, so a deadline could never end a
 * stage that spins; as a process, its deadline ends it, and everything it started, as it would a
 * command. A `process.exit` in it ends only it, and without a result that counts as a failure.
 *
 * The process imports the stage's module, calls its function with the options the runner chose,
 * logs to its own stdout (which the runner captures), and writes the result to the file it was given.
 */

export interface StageCall {
  /** Absolute path of the module whose default export is the stage. */
  module: string;
  id: string;
  args: string[];
  root: string;
  context: Context;
  mode: string;
  indexFile?: StageOptions["indexFile"];
  testClasses?: StageOptions["testClasses"];
  verbose: boolean;
  /** Where to write the {@link StageResult}, as JSON. */
  result: string;
}

/**
 * The argv that runs `call`. `--no-env-file`: the stage gets the runner's environment as it is,
 * `.env` already applied and `strip_env` already stripped; a fresh Bun would load `.env` again and
 * put back what was stripped (a `NODE_ENV` from `.env` then reaches every `bun test` the stage starts).
 */
export const stageArgv = (call: StageCall): string[] => [
  process.execPath,
  "--no-env-file",
  import.meta.path,
  JSON.stringify(call),
];

/** Run the call `json` describes, in this process. */
export async function runStageCall(json: string, logger: Logger = consoleLogger): Promise<void> {
  const call = JSON.parse(json) as StageCall;
  const stage = ((await import(call.module)) as { default?: Stage }).default;
  const command = stage?.id === call.id ? stage.command : undefined;
  if (typeof command !== "function") throw new Error(`${call.module} does not export the function stage "${call.id}"`);
  const options = {
    args: call.args,
    env: { ...process.env },
    logger,
    root: call.root,
    signal: new AbortController().signal,
    context: call.context,
    mode: call.mode,
    indexFile: call.indexFile,
    testClasses: call.testClasses,
    verbose: call.verbose,
    failOnOutput: stage?.failOnOutput ?? [],
  };
  const result = await Promise.try(() => command(options)).then(resultOf, (error: unknown) => ({
    success: false,
    error: describeThrown(error),
  }));
  writeFileSync(call.result, JSON.stringify(result));
}

/** What a stage function returned, as a result. Anything but a boolean or a result is a failure. */
export function resultOf(value: unknown): StageResult {
  if (typeof value === "boolean") return { success: value };
  if (typeof value === "object" && value !== null && typeof (value as StageResult).success === "boolean")
    return value as StageResult;
  return { success: false, error: `returned ${Bun.inspect(value)}: return true, false, or { success }` };
}

/** What a throw says: a subprocess error's own output when it has some, else the message, else the value. */
export function describeThrown(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { stderr, stdout } = error as Error & { stderr?: unknown; stdout?: unknown };
  const text = (v: unknown) => (typeof v === "string" || v instanceof Uint8Array ? v.toString().trim() : "");
  const output = text(stderr) || text(stdout);
  return output ? `${error.message}\n${output}` : error.message || error.name;
}

if (import.meta.main) await runStageCall(process.argv[2] ?? "{}");
