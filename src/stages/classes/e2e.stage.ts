import { REACT_ACT } from "../../output-guard.js";
import type { Stage } from "../../types.js";
import { runClass } from "../class-run.js";

/** In CI, or when asked for by name (`--only e2e`): too slow for every local run. */
export default {
  id: "e2e",
  description: "Run the end-to-end specs",
  phase: "test",
  modes: ["ci"],
  after: ["unit", "integration"],
  cores: "max",
  failOnOutput: REACT_ACT,
  command: (options) => runClass("e2e", options),
} satisfies Stage;
