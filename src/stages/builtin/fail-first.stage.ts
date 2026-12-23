import { loadConfig } from "../../config.js";
import { runFailFirst } from "../../fail-first.js";
import type { Stage } from "../../types.js";

/**
 * Opt-in: a test a change adds must fail without the change. After `test`, because it says nothing
 * about a test that fails here. Not in pre-commit: it checks out and installs a second tree.
 */
export default {
  id: "fail-first",
  description: "Tests this change adds fail without it",
  phase: "test",
  after: ["test"],
  modes: ["pre-push", "ci"],
  enabled: async (root) =>
    (await loadConfig(root)).stages["fail-first"].enabled || "opt-in: [stages.fail-first] enabled = true",
  command: async (options) => runFailFirst(options, (await loadConfig(options.root)).stages["fail-first"]),
} satisfies Stage;
