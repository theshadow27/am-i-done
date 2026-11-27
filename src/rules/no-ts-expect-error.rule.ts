import type { Rule } from "../engine/rule.ts";

export default {
  id: "no-ts-expect-error",
  type: "pattern",
  category: "conventions",
  pattern: /(?:\/\/|\/\*)\s*@ts-expect-error\b/g,
  scope: "comments",
  tests: "exclude",
  scold: "`@ts-expect-error` in shipped code silences a real type error.",
  guidance: [
    "Fix the type error, or correct the declaration that is wrong.",
    "It belongs only in specs that prove the type checker rejects something.",
  ],
} satisfies Rule;
