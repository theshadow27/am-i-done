import type { Rule } from "../engine/rule.js";

export default {
  id: "no-focused-tests",
  type: "pattern",
  category: "testing",
  // `.only` anywhere in a chain (`it.only.each`, `test.concurrent.only`), and the `f` prefixes.
  pattern: /\b(?:describe|it|test)(?:\.\w+)*\.only\b|\bf(?:it|describe)\s*\(/g,
  tests: "only",
  expected: 0,
  scold: "`.only` makes the rest of the file's tests stop running, and the run still passes.",
  guidance: ["Remove `.only`. To run one test while working, use `bun test -t <name>`."],
} satisfies Rule;
