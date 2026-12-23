import { REACT_ACT } from "../../output-guard.js";
import type { Stage } from "../../types.js";
import { runClass } from "../class-run.js";

/** In CI, or when asked for by name (`--only integration`): too slow for every local run. */
export default {
  id: "integration",
  description: "Run the integration specs",
  phase: "test",
  modes: ["ci"],
  after: ["unit"],
  cores: "max",
  failOnOutput: REACT_ACT,
  command: (options) => runClass("integration", options),
} satisfies Stage;
