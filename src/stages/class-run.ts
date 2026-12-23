import { type Config, loadConfig } from "../config.js";
import { bunfigTest } from "../spec-cache.js";
import { assignSpecs, type ClassConfig, configuredClasses, type TestClass } from "../test-classes.js";
import type { StageOptions, StageResult } from "../types.js";
import { bunTest, cachedRun, cacheOff } from "./bun-test.js";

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
  const args = [`--timeout=${own.test_timeout_ms}`, ...(own.coverage ? ["--coverage"] : []), ...options.args];
  const run = async (paths: readonly string[]) =>
    explainCoverage(id, checkCount(await bunTest({ ...options, args }, paths), paths), coverage);
  // Integration and e2e specs run things they do not import, which the cache cannot see change.
  const cached = id === "unit" && !own.coverage && cacheOff(config, options) === undefined;
  const result = cached ? await cachedRun(config, options, run, { name: id, specs: mine }) : await run(mine);
  return coverage.gap === undefined ? result : { ...result, warnings: [coverage.gap] };
}

/**
 * Bun treats a path as a filter over the files it scans, and says nothing about one that matched no
 * file when another did. So a pass counts only if as many files ran as were named.
 */
function checkCount(result: StageResult, paths: readonly string[]): StageResult {
  if (!result.success) return result;
  const ran = [...Bun.stripANSI(result.output as string).matchAll(/^Ran \d+ tests? across (\d+) files?\./gm)].at(
    -1,
  )?.[1];
  if (Number(ran) === paths.length) return result;
  return {
    ...result,
    success: false,
    error:
      `bun test ran ${ran ?? "an unknown number"} of the class's ${paths.length} spec files. Something keeps the rest from it ` +
      `(a [test] setting in bunfig.toml, a spec that exits the process); it was given:\n${paths.map((p) => `  ${p}`).join("\n")}`,
  };
}

interface Coverage {
  /** This class's process measures coverage against a threshold. */
  held: boolean;
  /** What the threshold does not see, when some classes are measured and others are not. */
  gap?: string;
}

/**
 * Bun applies `coverageThreshold` to each file, in each process, over what that process ran. Split
 * over classes, that never passes a file the whole suite would fail, as long as every class that
 * loads the file is measured; a file only an unmeasured class loads is judged by nobody, which is
 * the gap reported here. It can fail a file two classes cover between them: see
 * {@link explainCoverage}.
 */
function coverageOf(config: Config, id: TestClass, root: string): Coverage {
  const { coverage, coverageThreshold } = bunfigTest(root);
  const measured = (c: TestClass) => coverage === true || config.tests[c]?.coverage === true;
  if (coverageThreshold === undefined || !measured(id)) return { held: false };
  const unmeasured = configuredClasses(config.tests).filter((c) => !measured(c));
  if (unmeasured.length === 0) return { held: true };
  const gap = `coverage: a file that only the ${unmeasured.join(" and ")} specs load is not held to the threshold, because that class sets no \`coverage = true\``;
  return { held: true, gap };
}

/** Say when a failure is the threshold, seen by one class alone, and not a failing test. */
function explainCoverage(id: TestClass, result: StageResult, { held }: Coverage): StageResult {
  const output = Bun.stripANSI(result.output ?? "");
  if (result.success || !held || !/^\s*0 fail$/m.test(output) || /^\s*\d+ errors?$/m.test(output)) return result;
  return {
    ...result,
    error:
      `${result.error}: every test passed, so this is bunfig.toml's coverageThreshold, held against the ${id} specs alone. ` +
      `Coverage is not added up across classes: cover the files listed from the ${id} specs too`,
  };
}
