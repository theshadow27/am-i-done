import { describe, expect, it } from "bun:test";

import type { Rule } from "./rule.js";
import { testRule } from "./test-rule.js";

const base = { category: "conventions", scold: "no", guidance: ["fix"] };
const todo: Rule = { ...base, id: "no-todo", type: "pattern", pattern: /\bTODO\b/g, tests: "exclude" };

describe("testRule", () => {
  it("runs a rule over in-memory files it selects, with suppressions applied", async () => {
    const found = await testRule(todo, {
      "src/a.ts": "TODO();\n// doing-it-wrong-ignore no-todo: kept on purpose (#1)\nTODO();\n",
      "src/a.spec.ts": "TODO();\n",
      "notes.md": "TODO\n",
    });
    expect(found).toEqual([{ file: "src/a.ts", line: 1, column: 1, snippet: "TODO();", rule: "no-todo" }]);
  });

  it("gives an AST rule every file, under the parser asked for, and throws when the rule does", async () => {
    const exports: Rule = {
      ...base,
      id: "reexports",
      type: "check",
      ast: true,
      check(ctx) {
        for (const node of ctx.ast().program.body)
          if (node.type === "ExportAllDeclaration") {
            const target = ctx.ast(node.source.value.slice(2));
            ctx.violated(node.loc.start.line, 1, `${target.program.body.length}`);
          }
        return ctx.checked();
      },
    };
    const files = { "index.ts": 'export * from "./a.ts";', "a.ts": "export const a = 1;\nexport const b = 2;" };
    expect((await testRule(exports, files, { parser: "typescript" })).map((f) => f.snippet)).toEqual(["2"]);
    await expect(testRule(exports, { "index.ts": 'export * from "./gone.ts";' })).rejects.toThrow("failed on index.ts");
    expect(await testRule(todo, { "x.js": "TODO" }, { include: ["src/**"] })).toEqual([]);
  });
});
