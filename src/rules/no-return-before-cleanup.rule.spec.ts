import { describe, expect, it } from "bun:test";

import { testRule } from "../engine/test-rule.js";
import rule from "./no-return-before-cleanup.rule.js";

describe("no-return-before-cleanup", () => {
  it("flags a return that leaves a using declared in a bare switch case", async () => {
    // oxc rejects this syntax, so the fixture suite (run under both parsers) cannot hold it.
    const found = await testRule(
      rule,
      {
        "src/a.ts":
          "async function f() {\n  switch (n) {\n    case 1:\n      using dir = tmp();\n      return work(dir);\n  }\n}\n",
      },
      { parser: "typescript" },
    );
    expect(found.map((v) => v.line)).toEqual([5]);
  });
});
