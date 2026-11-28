import { existsSync } from "node:fs";
import { join } from "node:path";
import { BIOME_LEFTOVERS } from "../../output-guard.js";
import type { Stage, StageOptions } from "../../types.js";

const checkOnly = (options: StageOptions): StageOptions => ({ ...options, args: ["."] });

/**
 * Fixes what it safely can, then fails on anything left. CI and pre-commit only check: CI's fixes
 * would go nowhere, and a pre-commit fix lands in the working tree while the commit takes the index.
 * `--no-install` uses the project's own Biome, never a download of whatever is latest.
 */
export default {
  id: "lint",
  description: "Lint and format with Biome",
  command: "bun x --no-install biome check --error-on-warnings",
  args: ["--write", "."],
  ci: checkOnly,
  sh: (options) => (options.mode === "pre-commit" ? checkOnly(options) : true),
  ai: (options) => (options.mode === "pre-commit" ? checkOnly(options) : true),
  enabled: (root) => existsSync(join(root, "biome.json")) || existsSync(join(root, "biome.jsonc")) || "no biome.json",
  before: ["typecheck", "rules"],
  writes: ["*"],
  failOnOutput: BIOME_LEFTOVERS,
  onFailure: "Fix what Biome can: bun x biome check --write . (then stage the changes)",
} satisfies Stage;
