import { type Config, loadConfig } from "../../config.ts";
import { REACT_ACT, scanOutput } from "../../output-guard.ts";
import { spawnCaptured } from "../../spawn.ts";
import { measuresCoverage, planSpecs } from "../../spec-cache.ts";
import type { Stage, StageOptions, StageResult } from "../../types.ts";

async function bunTest(options: StageOptions, paths: string[]): Promise<StageResult> {
  const argv = ["bun", "test", ...options.args, ...paths.map((p) => `./${p}`)];
  const r = await spawnCaptured(argv, { cwd: options.root, env: options.env, signal: options.signal });
  if (r.code === 0) return { success: true, output: r.output };
  return { success: false, output: r.output, error: r.error ?? `exit code ${r.code ?? r.signal}` };
}

/** Why the spec cache sits this run out, if it does. */
function cacheOff(config: Config, options: StageOptions): string | undefined {
  if (!config.cache.specs) return "off";
  if (options.context === "ci") return "never used in CI";
  if (options.args.length > 0) return "off for a run with arguments of its own";
  if (measuresCoverage(options.root)) return "off: bunfig.toml measures coverage, which needs every spec";
  return undefined;
}

/**
 * `bun test`. With `[cache] specs = true`, outside CI, with no arguments of its own and no coverage
 * in bunfig.toml, only the specs whose inputs changed since they last passed. Not in pre-commit: a
 * commit should not wait for the suite. A project with no specs fails here, on purpose, cache or not.
 */
export default {
  id: "test",
  description: "Run the specs with bun test",
  phase: "test",
  modes: ["default", "pre-push", "ci"],
  cores: "max",
  failOnOutput: REACT_ACT,
  command: async (options) => {
    const config = await loadConfig(options.root);
    const off = cacheOff(config, options);
    if (off !== undefined) {
      const result = await bunTest(options, []);
      return off === "off" ? result : { ...result, output: `${result.output}\nspec cache ${off}` };
    }
    const plan = planSpecs(options.root, config.run.out_dir, options.env);
    if (plan.stale.length + plan.fresh.length === 0) return { success: false, error: "no specs found" };
    if (plan.stale.length === 0)
      return { success: true, output: `all ${plan.fresh.length} spec(s) unchanged since they passed` };
    const result = await bunTest(options, plan.stale);
    // The runner's output rules have not run yet; a pass they would fail must not be remembered.
    if (result.success && scanOutput(result.output ?? "", options.failOnOutput).length === 0) plan.recordPass();
    const note = `ran ${plan.stale.length} changed spec(s); ${plan.fresh.length} unchanged since they passed`;
    return { ...result, output: `${result.output}\n${note}` };
  },
} satisfies Stage;
