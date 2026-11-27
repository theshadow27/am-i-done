import type { Rule } from "../engine/rule.ts";

export default {
  id: "no-as-any",
  type: "pattern",
  category: "conventions",
  pattern: /\bas\s+any\b/g,
  scold: "`as any` switches the type checker off for everything downstream of the cast.",
  guidance: [
    "Give the value its real type, or narrow it with a type guard.",
    "For data from outside (JSON, env, files), parse it with a schema instead of asserting a shape.",
    "If two types truly do not line up, `as unknown as T` at least says so where it happens.",
  ],
} satisfies Rule;
