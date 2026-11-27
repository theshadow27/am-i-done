import type { Rule } from "../engine/rule.ts";

export default {
  id: "no-skipped-tests",
  type: "pattern",
  category: "testing",
  pattern: /\b(?:describe|it|test)\.(?:skip|todo)\s*\(|\b(?:xit|xdescribe)\s*\(/g,
  tests: "only",
  expected: 0,
  scold: "A skipped test passes without testing anything, and nothing says it is still skipped.",
  guidance: [
    "Fix the test, or delete it.",
    "If it must wait, suppress it with the issue that tracks the fix: // doing-it-wrong-ignore no-skipped-tests: <why> (#123)",
    "A test that only applies somewhere (one OS, one runtime) uses `it.skipIf(...)`, which says when.",
  ],
} satisfies Rule;
