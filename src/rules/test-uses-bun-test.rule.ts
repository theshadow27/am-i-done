import type { Rule } from "../engine/rule.js";

const FOREIGN = /^(?:vitest|jest|@jest\/globals|node:test|mocha)$/;
const USES_TEST_API = /\b(?:describe|it|test|expect)\s*\(/;
/**
 * A spec may take its test API from a wrapper of its own (`import { test } from "./setup"`, which
 * re-exports bun:test with a fixture, or gates it), or be a Playwright spec, which Playwright's
 * runner runs. Either way it imports the names it uses, which is what the rule asks.
 */
const IMPORTED_API =
  /\bimport\s*(?:type\s+)?\{[^}]*\b(?:describe|it|test)\b[^}]*\}\s*from\s*["'](?:\.{1,2}\/[^"']*|@playwright\/test)["']/;

export default {
  id: "test-uses-bun-test",
  type: "check",
  category: "testing",
  tests: "only",
  expected: 0,
  scold: "Specs import their test API from `bun:test`, explicitly.",
  guidance: [
    'Add `import { describe, expect, it } from "bun:test";` (naming what the file uses).',
    "Replace vitest, jest or node:test imports: bun:test is compatible with their API.",
  ],
  check(ctx) {
    const { imports, content } = ctx.file;
    const foreign = imports.find((specifier) => FOREIGN.test(specifier));
    if (foreign !== undefined) ctx.violated(1, 1, `imports "${foreign}"`);
    else if (!imports.includes("bun:test") && !IMPORTED_API.test(content) && USES_TEST_API.test(content))
      ctx.violated(1, 1, "uses the test API without importing bun:test");
    return ctx.checked();
  },
} satisfies Rule;
