import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import { resolve } from "node:path";

import { bunfigTest } from "./bunfig-test.js";
import { fileTimes } from "./junit.js";
import type { TestClass, TestsConfig } from "./test-classes.js";
import { tmpFile } from "./tmp.js";
import type { StageOptions, StageResult } from "./types.js";

/**
 * Names the spec files that take longer than a budget. One slow file is never what makes someone
 * look: the suite is ten seconds longer than last week, and still passes.
 *
 * The times are the ones in Bun's JUnit report: per file, wall clock, with loading it and its hooks.
 * They depend on the machine, so this only ever warns, and only where a time says something about the
 * file: not in CI, whose machines are slower and vary, and not where more is waiting for a core than
 * there are cores. Nor for a run that failed, which has something else to say.
 */

/** How many files a warning names. */
const SHOWN = 5;

/** The budget for one class's files, or for the `test` stage's. 0: no warning. */
export const slowFileBudget = (tests: TestsConfig, id?: TestClass): number =>
  (tests.slow_file_ms && id ? tests[id]?.slow_file_ms : undefined) ?? tests.slow_file_ms;

/** The value of `--name=value` or `--name value`. The last one counts, as it does for Bun. */
function flag(args: readonly string[], name: string): string | undefined {
  const values = args.flatMap((arg, i) => {
    if (arg === name) return args.slice(i + 1, i + 2);
    return arg.startsWith(`${name}=`) ? arg.slice(name.length + 1) : [];
  });
  return values.at(-1);
}

/** Where this run's report will be, and the arguments that put it there. `undefined`: there will be none. */
function reportOf({ root, args }: StageOptions, scratch: string): { path: string; args: string[] } | undefined {
  // bunfig.toml's path wins over the command line's, and a second report would take the place of the first.
  const own = bunfigTest(root).reporter?.junit ?? flag(args, "--reporter-outfile");
  if (typeof own === "string") return { path: resolve(root, own), args: [] };
  // Bun 1.5 uses one `--reporter`, the last: a project's own `--reporter=dots` would be lost, or the report.
  if (flag(args, "--reporter") !== undefined) return undefined;
  return { path: scratch, args: ["--reporter=junit", `--reporter-outfile=${scratch}`] };
}

const writtenAt = (path: string): number | undefined => statSync(path, { throwIfNoEntry: false })?.mtimeMs;

/** How often Bun runs each file: its report adds the runs up. */
const runsOf = ({ root, args }: StageOptions): number =>
  Number(flag(args, "--rerun-each") ?? bunfigTest(root).rerunEach) || 1;

/** With a decimal: rounded, a file just over the budget would read as equal to it. */
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

function describeSlow(times: ReadonlyArray<readonly [string, number]>, budget: number, id?: TestClass): string {
  const named = times.slice(0, SHOWN).map(([file, ms]) => `${file} ${seconds(ms)}`);
  const more = times.length > SHOWN ? ` and ${times.length - SHOWN} more` : "";
  const move =
    id === "integration" || id === "e2e" ? "" : ", or move it to the integration class ([tests.integration])";
  return (
    `slow spec files (over ${budget / 1000}s): ${named.join(", ")}${more}. ` +
    `Split the file, share its setup between tests${move}`
  );
}

/** `run` the specs, and add a warning that names the files over `budget` ms, slowest first. */
export async function withSlowFiles(
  budget: number,
  options: StageOptions,
  run: (options: StageOptions) => Promise<StageResult>,
  id?: TestClass,
): Promise<StageResult> {
  if (budget === 0 || options.context === "ci") return run(options);
  const load = () => os.loadavg()[0] as number;
  const before = load();
  let result: StageResult;
  let xml: string | undefined;
  {
    using scratch = tmpFile("junit.xml");
    const report = reportOf(options, scratch.path);
    const earlier = report && writtenAt(report.path);
    result = await run({ ...options, args: [...(report?.args ?? []), ...options.args] });
    const written = report && writtenAt(report.path);
    // A report that was there before is of another run.
    if (report && written !== undefined && written !== earlier) xml = readFileSync(report.path, "utf8");
  }
  if (!result.success || xml === undefined) return result;
  const runs = runsOf(options);
  const slow = [...fileTimes(xml)]
    .map(([file, ms]) => [file, ms / runs] as const)
    .filter(([, ms]) => ms > budget)
    .sort((a, b) => b[1] - a[1]);
  if (slow.length === 0) return result;
  const warning = describeSlow(slow, budget, id);
  // Both ends: the average is over a minute, so load that came during the run shows only after it.
  const busiest = Math.max(before, load());
  const cores = os.availableParallelism();
  if (busiest > cores)
    return {
      ...result,
      output: `${result.output}\nnot a warning, with a host load of ${busiest.toFixed(1)} on ${cores} cores: ${warning}`,
    };
  return { ...result, warnings: [...(result.warnings ?? []), warning] };
}
