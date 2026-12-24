import { join } from "node:path";

import { type Config, parseConfig } from "../config.js";
import { loadRules, runEngine } from "../engine/engine.js";
import { formatResult } from "../engine/report.js";
import { PLAIN } from "../log.js";
import type { TestClass } from "../test-classes.js";
import { today } from "../today.js";
import type { StageResult } from "../types.js";

/**
 * What integration and e2e specs are held to beyond passing. They are the ones that make real
 * directories and start real processes, so they are the ones that leave them behind.
 */

/** `bun test` arguments and environment that make a temp directory a spec never disposed fail the run. */
export const STRICT_TEMP = {
  args: [`--preload=${join(import.meta.dir, "..", "tmp-preload.ts")}`],
  env: { AM_I_DONE_TMP_STRICT: "1" },
};

/**
 * `no-raw-temp` over these specs whatever `[rules]` says: not skipped, not excluded, not turned off
 * with `recommended`. The strict preload sees only directories made through the helper, so a spec
 * exempt from the rule would be exempt from both. What still excuses a line is a suppression that
 * gives its reason (a comment, or `[[suppression.waive]]`).
 */
export async function rawTemps(config: Config, specs: readonly string[]): Promise<StageResult | undefined> {
  const defaults = parseConfig("", config.root).rules;
  const own: Config = { ...config, rules: { ...defaults, dirs: [] } };
  const result = await runEngine(own, await loadRules(own), { today: today(), only: ["no-raw-temp"], paths: specs });
  if (result.violations.length === 0 && result.problems.length === 0) return undefined;
  const output = formatResult(result, { all: true, style: PLAIN, timings: false, slowRuleMs: 0 });
  return { success: false, output, error: "these specs make temp files by hand (no-raw-temp has no exemption here)" };
}

/** A result with what its specs left running: a failure, or for a unit class a warning. */
export function withLeftovers(
  id: TestClass,
  result: StageResult,
  survivors: readonly string[] | undefined,
): StageResult {
  if (survivors === undefined) return result;
  const named = survivors.length > 0 ? `:\n${survivors.map((s) => `  ${s}`).join("\n")}` : "";
  const message = `the ${id} specs left processes running, which were ended: stop each server and await each child${named}`;
  if (id === "unit") return { ...result, warnings: [message] };
  return { ...result, success: false, error: [result.error, message].filter(Boolean).join("; ") };
}
