import { loadConfig } from "../../config.js";
import { loadRules, runEngine } from "../../engine/engine.js";
import { bySlowest, formatResult, formatSlowRule, SLOWEST_RULES, slowRules } from "../../engine/report.js";
import { PLAIN } from "../../log.js";
import { today } from "../../today.js";
import type { Stage, StageOptions, StageResult } from "../../types.js";

type RulesStageOptions = Pick<StageOptions, "root" | "args" | "verbose">;

/**
 * The rules stage's work. `now` is the clock its durations are measured on, in ms; a test passes its
 * own so that what counts as slow does not depend on how loaded the machine is.
 */
export async function runRulesStage(
  { root, args, verbose }: RulesStageOptions,
  now: () => number = () => performance.now(),
): Promise<StageResult> {
  const started = now();
  const config = await loadConfig(root);
  const result = await runEngine(config, await loadRules(config), { today: today(), now });
  const budget = config.rules.slowRuleMs;
  const slow = slowRules(result.timings, budget);
  // The stage can be slow because many rules are each under the per-rule budget.
  const stageSlow = budget > 0 && now() - started > budget;
  const asked = (args ?? []).includes("--timings") || verbose === true;
  const warnings = [
    ...(result.warnings.length > 0 ? [`${result.warnings.length} rule violation(s) that do not block yet`] : []),
    ...slow.map((timing) => formatSlowRule(timing, budget)),
  ];
  // A passing stage hides its output, so a slow run also names its slowest rules in the warnings.
  if (slow.length > 0 || stageSlow) {
    const named = bySlowest(result.timings)
      .slice(0, SLOWEST_RULES)
      .map((t) => `${t.id} ${Math.round(t.ms)}ms`)
      .join(", ");
    warnings.push(`slowest rules: ${named}`);
  }
  return {
    success: result.violations.length === 0 && result.problems.length === 0,
    output: formatResult(result, {
      all: false,
      style: PLAIN,
      timings: asked || slow.length > 0 || stageSlow,
      slowRuleMs: budget,
    }),
    warnings,
  };
}

/** In-process: the rules share the runner's process and read every file once. */
export default {
  id: "rules",
  description: "Check the project's rules (doing-it-wrong)",
  command: (options) => runRulesStage(options),
  onFailure: "Fix each violation as its guidance says; see one rule with: bun run doing-it-wrong --rule <id>",
} satisfies Stage;
