import { existsSync } from "node:fs";
import { join } from "node:path";

import { BIOME_LEFTOVERS } from "../../output-guard.js";
import type { Stage, StageOptions } from "../../types.js";

const checkOnly = (options: StageOptions): StageOptions => ({ ...options, args: ["."] });
const HOOK_MODES = new Set(["pre-commit", "pre-push"]);

/**
 * Fixes what it safely can, then fails on anything left. CI, pre-commit and pre-push only check:
 * CI's fixes would go nowhere, a pre-commit fix lands in the working tree while the commit takes the
 * index, and a pre-push fix lands in the working tree while the push sends the commits.
 * `--no-install` uses the project's own Biome, never a download of whatever is latest.
 */
export default {
  id: "lint",
  description: "Lint and format with Biome",
  command: "bun x --no-install biome check --error-on-warnings",
  args: ["--write", "."],
  ci: checkOnly,
  sh: (options) => (HOOK_MODES.has(options.mode) ? checkOnly(options) : true),
  ai: (options) => (HOOK_MODES.has(options.mode) ? checkOnly(options) : true),
  enabled: (root) => existsSync(join(root, "biome.json")) || existsSync(join(root, "biome.jsonc")) || "no biome.json",
  before: ["typecheck", "rules"],
  writes: ["*"],
  failOnOutput: BIOME_LEFTOVERS,
  onFailure: "Fix what Biome can: bun x biome check --write . (then stage the changes)",
} satisfies Stage;
