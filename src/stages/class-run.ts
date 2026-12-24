import { join } from "node:path";

import { bunfigTest } from "../bunfig-test.js";
import { type Config, loadConfig } from "../config.js";
import { slowFileBudget, withSlowFiles } from "../slow-files.js";
import { assignSpecs, type ClassConfig, configuredClasses, type TestClass } from "../test-classes.js";
import type { StageOptions, StageResult } from "../types.js";
import { bunTestAndLeftovers, cachedRun, cacheOff, checkCount, noteCacheOff, SETTLE_MS } from "./bun-test.js";
import { rawTemps, STRICT_TEMP, withLeftovers } from "./class-hygiene.js";

const IO_FENCE = join(import.meta.dir, "..", "io-fence-preload.ts");

/**
 * One test class's stage: check that every spec file of the project has exactly one class (whichever
 * class runs, so a local run of the unit specs still catches a spec nothing claims), then
 * `bun test` over this class's files, named one by one.
 */
export async function runClass(id: TestClass, options: StageOptions): Promise<StageResult> {
  const config = await loadConfig(options.root);
  const { specs, problems } = assignSpecs(options.root, config.tests);
  if (problems.length > 0)
    return { success: false, error: `test classes in done.toml:\n${problems.map((p) => `  ${p}`).join("\n")}` };
  const mine = specs.get(id) as readonly string[];
  const own = config.tests[id] as ClassConfig;
  // Measured on Bun 1.4.5 and 1.5.0: a `false` there wins over `--coverage`, in silence.
  if (own.coverage && bunfigTest(options.root).coverage === false)
    return {
      success: false,
      error: `[tests.${id}] sets coverage = true, but \`coverage = false\` in bunfig.toml overrides it: delete that line`,
    };
  const coverage = coverageOf(config, id, options.root);
  const strict = id === "unit" ? undefined : STRICT_TEMP;
  const raw = strict && (await rawTemps(config, mine));
  if (raw !== undefined) return raw;
  const args = [
    `--timeout=${own.test_timeout_ms}`,
    ...(own.coverage ? ["--coverage"] : []),
    ...(strict?.args ?? []),
    ...(id === "unit" && config.tests.unit?.io_fence ? [`--preload=${IO_FENCE}`] : []),
    ...reportDir(config, id, options.root),
    ...options.args,
  ];
  const classOptions = { ...options, args, env: { ...options.env, ...strict?.env } };
  const runTimed = async (timed: StageOptions, paths: readonly string[]) => {
    const { result, survivors } = await bunTestAndLeftovers(timed, paths, SETTLE_MS);
    return withLeftovers(id, checkCount(explainCoverage(id, result, coverage), paths), survivors);
  };
  const budget = slowFileBudget(config.tests, id);
  const run = (paths: readonly string[]) => withSlowFiles(budget, classOptions, (timed) => runTimed(timed, paths), id);
  const off = classCacheOff(id, config, options);
  const result =
    off === undefined
      ? await cachedRun(config, options, run, { name: id, specs: mine })
      : noteCacheOff(await run(mine), off);
  if (coverage.gap === undefined) return result;
  return { ...result, warnings: [...(result.warnings ?? []), coverage.gap] };
}

/** Integration and e2e specs run things they do not import, which the cache cannot see change. */
function classCacheOff(id: TestClass, config: Config, options: StageOptions): string | undefined {
  if (id !== "unit") return "off";
  const measured = config.tests.unit?.coverage === true;
  return (
    cacheOff(config, options) ??
    (measured ? "off: [tests.unit] in done.toml measures coverage, which needs every spec" : undefined)
  );
}

interface Coverage {
  /** The threshold this class's process holds each file to, as Bun reads it, when it measures coverage at all. */
  threshold?: unknown;
  /** What the threshold does not see, when some classes are measured and others are not. */
  gap?: string;
}

const isMeasured = (config: Config, id: TestClass, root: string): boolean =>
  bunfigTest(root).coverage === true || config.tests[id]?.coverage === true;

/** A directory of its own for the class's coverage report (`lcov.info`), where another class would write over it. */
function reportDir(config: Config, id: TestClass, root: string): string[] {
  const measured = configuredClasses(config.tests).filter((c) => isMeasured(config, c, root));
  return measured.length > 1 && measured.includes(id) ? [`--coverage-dir=coverage/${id}`] : [];
}

/**
 * Bun applies `coverageThreshold` to each file, in each process, over what that process ran. Split
 * over classes, that never passes a file the whole suite would fail, as long as every class that
 * loads the file is measured; a file only an unmeasured class loads is judged by nobody, which is
 * the gap reported here. It can fail a file two classes cover between them: see
 * {@link explainCoverage}.
 */
function coverageOf(config: Config, id: TestClass, root: string): Coverage {
  const { coverageThreshold: threshold } = bunfigTest(root);
  const measured = (c: TestClass) => isMeasured(config, c, root);
  if (threshold === undefined || !measured(id)) return {};
  const unmeasured = configuredClasses(config.tests).filter((c) => !measured(c));
  if (unmeasured.length === 0) return { threshold };
  const tables = unmeasured.map((c) => `[tests.${c}]`).join(" and ");
  const gap = `coverage: a file that only the ${unmeasured.join(" and ")} specs load is not held to the threshold, without \`coverage = true\` in ${tables}`;
  return { threshold, gap };
}

/** The files Bun's coverage table shows under `threshold` (a fraction, or one each for lines and functions). */
function filesBelow(output: string, threshold: unknown): string[] {
  const { lines, functions } = (
    typeof threshold === "object" ? threshold : { lines: threshold, functions: threshold }
  ) as { lines?: number; functions?: number };
  return [...output.matchAll(/^ *(\S.*?) *\| *([\d.]+) *\| *([\d.]+) *\|/gm)]
    .filter(([, file, funcs, covered]) => {
      const under = (percent: string | undefined, floor = 0) => Number(percent) < floor * 100;
      return file !== "All files" && (under(funcs, functions) || under(covered, lines));
    })
    .map(([, file]) => file as string);
}

/**
 * Say when a failure is the threshold, seen by one class alone, and not a failing test. Bun does not
 * name the threshold when it fails on it, so only a file its table shows below it is proof; without
 * one (an lcov-only reporter prints no table) the threshold is offered as a possible cause.
 */
function explainCoverage(id: TestClass, result: StageResult, { threshold }: Coverage): StageResult {
  const output = Bun.stripANSI(result.output ?? "");
  if (result.success || threshold === undefined) return result;
  if (!/^\s*0 fail$/m.test(output) || /^\s*\d+ errors?$/m.test(output)) return result;
  const below = filesBelow(output, threshold);
  const why =
    below.length > 0
      ? `no test failed, but ${below.join(", ")} ${below.length > 1 ? "are" : "is"} below bunfig.toml's coverageThreshold, held against the ${id} specs alone. ` +
        `Coverage is not added up across classes: cover the rest from the ${id} specs too`
      : `no test failed; it may be bunfig.toml's coverageThreshold, which is held against the ${id} specs alone`;
  return { ...result, error: `${result.error}: ${why}` };
}
