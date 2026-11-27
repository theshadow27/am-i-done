import type { Rule } from "../engine/rule.ts";

export default {
  id: "no-focused-tests",
  type: "pattern",
  category: "testing",
  pattern: /\b(?:describe|it|test)\.only\s*\(/g,
  tests: "only",
  expected: 0,
  scold: "`.only` makes the rest of the file's tests stop running, and the run still passes.",
  guidance: ["Remove `.only`. To run one test while working, use `bun test -t <name>`."],
} satisfies Rule;
