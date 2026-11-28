import type { Rule } from "../engine/rule.js";

export default {
  id: "no-ts-ignore",
  type: "pattern",
  category: "conventions",
  // TypeScript's own grammar: the directive opens a comment line, after any `/` and `*` (`//`, `///`,
  // `/*`, `/**`, a JSDoc ` * `). A mention later in the text is prose.
  pattern: /(?<=^[ \t]*(?:\/{2,3}|\/\*+|\*+)?[ \t]*\**[ \t]*)@ts-(?:ignore|nocheck)\b/gm,
  scope: "comments",
  scold: "`@ts-ignore` and `@ts-nocheck` hide every error on the line or in the file, including future ones.",
  guidance: [
    "Fix the type error; the checker is usually right.",
    "In a spec that proves a type is rejected, use `@ts-expect-error`, which fails once the error is gone.",
  ],
} satisfies Rule;
