import type { Rule } from "../engine/rule.ts";

export default {
  id: "no-skipped-tests",
  type: "pattern",
  category: "testing",
  // `.skip`/`.todo` anywhere in a chain (`it.skip.each`, an alias `const s = it.skip`), a constant
  // condition (`skipIf(true)`, `if(false)`), and the `x` prefixes. `skipIf(<a real condition>)` says
  // when, and is fine.
  pattern:
    /\b(?:describe|it|test)(?:\.\w+)*\.(?:skip|todo)\b(?!If)|\b(?:describe|it|test)\.(?:skipIf|todoIf)\(\s*(?:true|1|!0)\s*\)|\b(?:describe|it|test)\.if\(\s*(?:false|0|!1)\s*\)|\bx(?:it|describe|test)\s*\(/g,
  tests: "only",
  expected: 0,
  scold: "A skipped test passes without testing anything, and nothing says it is still skipped.",
  guidance: [
    "Fix the test, or delete it.",
    "If it must wait, suppress it with the issue that tracks the fix: // doing-it-wrong-ignore no-skipped-tests: <why> (#123)",
    "A test that only applies somewhere (one OS, one runtime) uses `it.skipIf(<condition>)`, which says when.",
  ],
} satisfies Rule;
