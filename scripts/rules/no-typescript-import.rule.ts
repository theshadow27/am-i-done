import type { Rule } from "am-i-done";

/**
 * Projects type-check this package's source, and TypeScript 7 exports none of the compiler's types: one
 * `import type { Node } from "typescript"` fails their gate. The declarations of `@typescript-eslint/*` have
 * such imports. The compiler is here only as a parser, which `ast.ts` loads by a name no checker follows.
 */
export default {
  id: "no-typescript-import",
  type: "pattern",
  category: "architecture",
  files: ["{bin,samples,src,templates}/**/*.ts"],
  tests: "exclude",
  // Not a rule of type "import", which does not see `import type`.
  pattern: /\b(?:from|import|require)\s*\(?\s*["'](?:typescript|@typescript-eslint\/[\w-]+)["'/]/g,
  scope: "all",
  scold: "Shipped source imports from typescript, or from a package whose types do.",
  guidance: ["Take the tree's types from `src/engine/ast.ts` (`TSESTree`), and parse through `ctx.ast()`."],
} satisfies Rule;
