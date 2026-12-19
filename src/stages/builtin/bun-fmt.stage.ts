import type { Stage, StageOptions } from "../../types.js";
import { bunfigHas } from "../bunfig.js";

const checkOnly = (options: StageOptions): StageOptions => ({ ...options, args: ["--check", "."] });
const HOOK_MODES = new Set(["pre-commit", "pre-push"]);

/**
 * Writes the formatted tree locally, and only checks in CI, pre-commit and pre-push: a fix there
 * would land in the working tree while the commit takes the index, or the push sends the commits.
 * `--no-script`: a package.json `fmt` script may wrap this command. Runs after `bun-lint`, so a
 * lint fix is formatted before typecheck and the rules read the tree. Bun 1.4.5 has `bun fmt`.
 */
export default {
  id: "bun-fmt",
  description: "Format with bun fmt",
  command: "bun fmt --no-script",
  args: ["."],
  ci: checkOnly,
  sh: (options) => (HOOK_MODES.has(options.mode) ? checkOnly(options) : true),
  ai: (options) => (HOOK_MODES.has(options.mode) ? checkOnly(options) : true),
  enabled: (root) => bunfigHas(root, "fmt") || "no [fmt] in bunfig.toml",
  before: ["typecheck", "rules"],
  writes: ["*"],
  onFailure: "Format the tree: bun fmt (then stage the changes)",
} satisfies Stage;
