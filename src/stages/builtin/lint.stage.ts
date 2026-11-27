import { existsSync } from "node:fs";
import { join } from "node:path";
import { BIOME_LEFTOVERS } from "../../output-guard.ts";
import type { Stage } from "../../types.ts";

/** Fixes what it safely can, then fails on anything left; CI only checks, since its fixes would go nowhere. */
export default {
  id: "lint",
  description: "Lint and format with Biome",
  command: "bun x biome check --error-on-warnings",
  args: ["--write", "."],
  ci: (options) => ({ ...options, args: ["."] }),
  enabled: (root) => existsSync(join(root, "biome.json")) || existsSync(join(root, "biome.jsonc")),
  before: ["typecheck", "rules"],
  writes: ["*"],
  failOnOutput: BIOME_LEFTOVERS,
} satisfies Stage;
