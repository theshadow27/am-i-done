/**
 * The public API: what a project's `*.stage.ts` and `*.rule.ts` files import.
 *
 *   import type { Stage } from "am-i-done";
 *   export default { id: "docs", description: "Build the docs", command: "bun run docs" } satisfies Stage;
 */
export { type Ast, type Parser, type Raw, type TSESTree, walk } from "./engine/ast.js";
export type { ImportGraph } from "./engine/graph.js";
export type { CheckRule, FileMeta, ImportRule, PatternRule, Rule, RuleContext, Verdict } from "./engine/rule.js";
export { type Found, type TestRuleOptions, testRule } from "./engine/test-rule.js";
export { BIOME_LEFTOVERS, REACT_ACT } from "./output-guard.js";
export { type SpawnOptions, type SpawnResult, spawnCaptured } from "./spawn.js";
export type {
  Context,
  ContextFilter,
  Logger,
  OutputRule,
  Phase,
  Stage,
  StageFunction,
  StageOptions,
  StageResult,
} from "./types.js";
export type { TestClass, TestsConfig } from "./test-classes.js";
export type { WarnUntil } from "./waivers.js";
