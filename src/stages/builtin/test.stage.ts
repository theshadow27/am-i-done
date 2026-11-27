import { REACT_ACT } from "../../output-guard.ts";
import type { Stage } from "../../types.ts";

/** Not in pre-commit: a commit should not wait for the suite. A project with no specs fails here, on purpose. */
export default {
  id: "test",
  description: "Run the specs with bun test",
  command: "bun test",
  phase: "test",
  modes: ["default", "pre-push", "ci"],
  cores: "max",
  failOnOutput: REACT_ACT,
} satisfies Stage;
