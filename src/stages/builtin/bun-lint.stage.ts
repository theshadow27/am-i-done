import type { Stage, StageOptions } from "../../types.js";
import { bunfigHas } from "../bunfig.js";

const checkOnly = (options: StageOptions): StageOptions => ({ ...options, args: ["."] });
const HOOK_MODES = new Set(["pre-commit", "pre-push"]);

/**
 * Fixes what it safely can, then fails on anything left. CI, pre-commit and pre-push only check:
 * CI's fixes would go nowhere, a pre-commit fix lands in the working tree while the commit takes the
 * index, and a pre-push fix lands in the working tree while the push sends the commits.
 * `--no-script`: a package.json `lint` script may be this gate, or a wrapper around it.
 * `--max-warnings 0`: a warning is a finding, even when the project's bunfig allows some.
 * Bun 1.4.5 has no `bun lint`; a CI job on that version skips this stage.
 */
export default {
  id: "bun-lint",
  description: "Lint with bun lint",
  command: "bun lint --no-script --max-warnings 0",
  args: ["--fix", "."],
  ci: checkOnly,
  sh: (options) => (HOOK_MODES.has(options.mode) ? checkOnly(options) : true),
  ai: (options) => (HOOK_MODES.has(options.mode) ? checkOnly(options) : true),
  enabled: (root) => bunfigHas(root, "lint") || "no [lint] in bunfig.toml",
  before: ["bun-fmt", "typecheck", "rules"],
  writes: ["*"],
  onFailure: "Fix what bun lint can: bun lint --fix (then stage the changes)",
} satisfies Stage;
