import { REACT_ACT } from "../../output-guard.js";
import type { Stage } from "../../types.js";
import { runClass } from "../class-run.js";

/** In every mode, pre-commit included: unit specs are the fast ones. */
export default {
  id: "unit",
  description: "Run the unit specs",
  phase: "test",
  cores: "max",
  failOnOutput: REACT_ACT,
  command: (options) => runClass("unit", options),
} satisfies Stage;
