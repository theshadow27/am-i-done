/**
 * The public API: what a project's `*.stage.ts` and `*.rule.ts` files import.
 *
 *   import type { Stage } from "am-i-done";
 *   export default { id: "docs", description: "Build the docs", command: "bun run docs" } satisfies Stage;
 */
export { type Ast, type Parser, type Raw, type TSESTree, walk } from "./engine/ast.ts";
export type { ImportGraph } from "./engine/graph.ts";
export type { CheckRule, FileMeta, ImportRule, PatternRule, Rule, RuleContext, Verdict } from "./engine/rule.ts";
export { BIOME_LEFTOVERS, REACT_ACT } from "./output-guard.ts";
export { type SpawnOptions, type SpawnResult, spawnCaptured } from "./spawn.ts";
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
} from "./types.ts";
export type { WarnUntil } from "./waivers.ts";
