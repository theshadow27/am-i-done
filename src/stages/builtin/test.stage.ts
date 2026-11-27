import { loadConfig } from "../../config.ts";
import { REACT_ACT } from "../../output-guard.ts";
import { spawnCaptured } from "../../spawn.ts";
import { planSpecs } from "../../spec-cache.ts";
import type { Stage, StageOptions, StageResult } from "../../types.ts";

async function bunTest(options: StageOptions, paths: string[]): Promise<StageResult> {
  const argv = ["bun", "test", ...options.args, ...paths.map((p) => `./${p}`)];
  const r = await spawnCaptured(argv, { cwd: options.root, env: options.env, signal: options.signal });
  const output = [r.stdout, r.stderr].filter(Boolean).join("\n");
  return r.code === 0
    ? { success: true, output }
    : { success: false, output, error: r.error ?? `exit code ${r.code ?? r.signal}` };
}

/**
 * `bun test`. With `[cache] specs = true`, outside CI and with no arguments of its own, only the specs
 * whose inputs changed since they last passed. Not in pre-commit: a commit should not wait for the
 * suite. A project with no specs fails here, on purpose.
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
    if (!config.cache.specs || options.context === "ci" || options.args.length > 0) return bunTest(options, []);
    const plan = planSpecs(options.root, config.run.out_dir, options.env);
    if (plan.stale.length === 0)
      return { success: true, output: `all ${plan.fresh.length} spec(s) unchanged since they passed` };
    const result = await bunTest(options, plan.stale);
    if (result.success) plan.recordPass();
    const note = `ran ${plan.stale.length} changed spec(s); ${plan.fresh.length} unchanged since they passed`;
    return { ...result, output: `${result.output}\n${note}` };
  },
} satisfies Stage;
