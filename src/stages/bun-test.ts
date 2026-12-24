import type { Config } from "../config.js";
import { discoverSpecs, runsWhenNamed } from "../discover-specs.js";
import { scanOutput } from "../output-guard.js";
import { spawnCaptured } from "../spawn.js";
import { measuresCoverage, planSpecs, type SpecShare } from "../spec-cache.js";
import type { StageOptions, StageResult } from "../types.js";

/** How long a process a suite has just killed gets to go before it counts as left running. */
export const SETTLE_MS = 1000;

/** `bun test` over `paths`, and the processes it left running (`undefined`: none). */
export async function bunTestAndLeftovers(
  options: StageOptions,
  paths: readonly string[],
  settleMs?: number,
): Promise<{ result: StageResult; survivors?: string[] }> {
  const argv = ["bun", "test", ...options.args, ...paths.map((p) => `./${p}`)];
  const { root: cwd, env, signal } = options;
  const r = await spawnCaptured(argv, { cwd, env, signal, ...(settleMs === undefined ? {} : { settleMs }) });
  const left = r.leftovers && r.survivors !== undefined ? { survivors: r.survivors } : {};
  if (r.code === 0) return { result: { success: true, output: r.output }, ...left };
  return { result: { success: false, output: r.output, error: r.error ?? `exit code ${r.code ?? r.signal}` }, ...left };
}

/** `bun test` over `paths` (none: whatever Bun finds). */
export const bunTest = async (options: StageOptions, paths: readonly string[]): Promise<StageResult> =>
  (await bunTestAndLeftovers(options, paths)).result;

/**
 * Bun treats a path as a filter over the files it scans, and says nothing about one that matched no
 * file when another did. So a pass counts only if as many files ran as were named.
 */
export function checkCount(result: StageResult, paths: readonly string[]): StageResult {
  if (!result.success) return result;
  const ran = [...Bun.stripANSI(result.output as string).matchAll(/^Ran \d+ tests? across (\d+) files?\./gm)].at(
    -1,
  )?.[1];
  if (Number(ran) === paths.length) return result;
  return {
    ...result,
    success: false,
    error:
      `bun test ran ${ran ?? "an unknown number"} of the ${paths.length} spec files it was given. Something keeps the rest from it ` +
      `(a [test] setting in bunfig.toml, a spec that exits the process, or one it may not read):\n${paths.map((p) => `  ${p}`).join("\n")}`,
  };
}

/** Why the spec cache sits this run out, if it does. */
export function cacheOff(config: Config, options: StageOptions): string | undefined {
  if (!config.cache.specs) return "off";
  if (options.context === "ci") return "never used in CI";
  if (options.args.length > 0) return "off for a run with arguments of its own";
  if (measuresCoverage(options.root)) return "off: bunfig.toml measures coverage, which needs every spec";
  const unnamed = discoverSpecs(options.root).find((s) => !runsWhenNamed(s));
  if (unnamed !== undefined)
    return `off: Bun runs ${unnamed} only in a run of every spec (its extension is in capitals)`;
  return undefined;
}

/** `result` with a line on why the cache sat the run out, for a project that turned it on. */
export const noteCacheOff = (result: StageResult, off: string): StageResult =>
  off === "off" ? result : { ...result, output: `${result.output}\nspec cache ${off}` };

/** `run` over the specs whose inputs changed since they last passed: the whole suite's, or one class's. */
export async function cachedRun(
  config: Config,
  options: StageOptions,
  run: (paths: readonly string[]) => Promise<StageResult>,
  share?: SpecShare,
): Promise<StageResult> {
  const plan = planSpecs(options.root, config.run.out_dir, options.env, share);
  if (plan.stale.length + plan.fresh.length === 0) return { success: false, error: "no specs found" };
  if (plan.stale.length === 0)
    return { success: true, output: `all ${plan.fresh.length} spec(s) unchanged since they passed` };
  const result = await run(plan.stale);
  // The runner's output rules have not run yet; a pass they would fail must not be remembered.
  if (result.success && scanOutput(result.output ?? "", options.failOnOutput).length === 0) plan.recordPass();
  const why =
    plan.unseen === undefined
      ? ""
      : `\nspec cache of no use: it cannot tell when the test preload "${plan.unseen}" changes, or a file that loads (see README, The spec cache)`;
  const note = `ran ${plan.stale.length} changed spec(s); ${plan.fresh.length} unchanged since they passed`;
  return { ...result, output: `${result.output}\n${note}${why}` };
}
