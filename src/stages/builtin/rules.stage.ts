import { loadConfig } from "../../config.js";
import { loadRules, runEngine } from "../../engine/engine.js";
import { formatResult } from "../../engine/report.js";
import { PLAIN } from "../../log.js";
import { today } from "../../today.js";
import type { Stage } from "../../types.js";

/** In-process: the rules share the runner's process and read every file once. */
export default {
  id: "rules",
  description: "Check the project's rules (doing-it-wrong)",
  command: async ({ root }) => {
    const config = await loadConfig(root);
    const result = await runEngine(config, await loadRules(config), { today: today() });
    const warnings =
      result.warnings.length > 0 ? [`${result.warnings.length} rule violation(s) that do not block yet`] : [];
    return {
      success: result.violations.length === 0 && result.problems.length === 0,
      output: formatResult(result, { all: false, style: PLAIN }),
      warnings,
    };
  },
  onFailure: "Fix each violation as its guidance says; see one rule with: bun run doing-it-wrong --rule <id>",
} satisfies Stage;
