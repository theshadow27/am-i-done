import type { Rule } from "../engine/rule.js";

export default {
  id: "no-ts-expect-error",
  type: "pattern",
  category: "conventions",
  // TypeScript's own grammar, as in no-ts-ignore.
  pattern: /(?<=^[ \t]*(?:\/{2,3}|\/\*+|\*+)?[ \t]*\**[ \t]*)@ts-expect-error\b/gm,
  scope: "comments",
  tests: "exclude",
  scold: "`@ts-expect-error` in shipped code silences a real type error.",
  guidance: [
    "Fix the type error, or correct the declaration that is wrong.",
    "It belongs only in specs that prove the type checker rejects something.",
  ],
} satisfies Rule;
