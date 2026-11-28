import type { Stage } from "am-i-done";

/**
 * The lockfile is what CI installs. A package.json edited without `bun install` (an agent adds a
 * dependency by hand, a merge takes one side's manifest) leaves them disagreeing, and the failure
 * shows up later as "works here, breaks in CI". `--frozen-lockfile` fails instead of rewriting it.
 */
export default {
  id: "lockfile",
  description: "bun.lock matches package.json",
  phase: "setup",
  command: "bun install --frozen-lockfile",
  writes: ["node_modules"],
  onFailure: ["Run `bun install` and commit bun.lock with the package.json change."],
} satisfies Stage;
