import { orphansStage } from "../../samples/stages/orphans.stage.js";

/** What this package loads without importing it. */
export default orphansStage([
  "scripts/*.ts",
  "src/rules/*.rule.ts", // the built-in rules and stages are found by glob
  "src/stages/builtin/*.stage.ts",
  "src/stages/classes/*.stage.ts",
  "src/testing.ts", // shared by the specs, and not published
]);
