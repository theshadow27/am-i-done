import type { Rule } from "am-i-done";

/**
 * Projects type-check this package's source, and TypeScript 7 exports none of the compiler's types: one
 * `import type { Node } from "typescript"` fails their gate. The compiler is here only as a parser, which
 * typescript-estree loads, and its types come from there too.
 */
export default {
  id: "no-typescript-import",
  type: "pattern",
  category: "architecture",
  files: ["{bin,samples,src,templates}/**/*.ts"],
  tests: "exclude",
  // Not a rule of type "import", which does not see `import type`.
  pattern: /\b(?:from|import|require)\s*\(?\s*["']typescript["'/]/g,
  scope: "all",
  scold: "Shipped source imports from typescript, which a project may have at a version without that export.",
  guidance: ["Take the type from `@typescript-eslint/typescript-estree` (`TSNode`), or parse through `ctx.ast()`."],
} satisfies Rule;
