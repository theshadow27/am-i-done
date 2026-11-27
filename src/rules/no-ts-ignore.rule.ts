import type { Rule } from "../engine/rule.ts";

export default {
  id: "no-ts-ignore",
  type: "pattern",
  category: "conventions",
  pattern: /(?:\/\/|\/\*)\s*@ts-(?:ignore|nocheck)\b/g,
  scope: "comments",
  scold: "`@ts-ignore` and `@ts-nocheck` hide every error on the line or in the file, including future ones.",
  guidance: [
    "Fix the type error; the checker is usually right.",
    "In a spec that proves a type is rejected, use `@ts-expect-error`, which fails once the error is gone.",
  ],
} satisfies Rule;
