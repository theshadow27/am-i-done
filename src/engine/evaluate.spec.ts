import { describe, expect, it } from "bun:test";

import { loadParser } from "./ast.js";
import { evaluate, wantsTests, workspace } from "./evaluate.js";
import { fileMeta } from "./files.js";
import type { Rule } from "./rule.js";

const base = { category: "conventions", scold: "no", guidance: ["fix it"] };
const run = (rule: Rule, path: string, content: string, requireIssue = true) => {
  const file = fileMeta("/r", path, content);
  const result = evaluate(rule, file, workspace("/r", new Map([[path, file]]), { requireIssue }));
  return { ...result, found: result.violations.map((v) => `${v.rule.id}@${v.line}:${v.column} ${v.snippet}`) };
};

describe("evaluate", () => {
  const asAny: Rule = { ...base, id: "no-as-any", type: "pattern", pattern: /\bas any\b/g };

  it("pattern: reports each match in code, not in comments or strings", () => {
    const content = 'const a = x as any;\n// as any\nconst s = "as any";\n  y as any';
    expect(run(asAny, "a.ts", content)).toEqual({
      checked: true,
      violations: expect.any(Array),
      found: ["no-as-any@1:13 const a = x as any;", "no-as-any@4:5 y as any"],
    });
  });

  it("pattern: sees comments and strings with scope all, only comments with scope comments, and whole non-scripts", () => {
    expect(run({ ...asAny, scope: "all" }, "a.ts", "// as any").found).toHaveLength(1);
    expect(run({ ...asAny, scope: "comments" }, "a.ts", 'x as any; "as any"; // as any').found).toEqual([
      'no-as-any@1:24 x as any; "as any"; // as any',
    ]);
    expect(run(asAny, "notes.md", "never write as any").found).toHaveLength(1);
  });

  it("import: reports each matching specifier where it is written", () => {
    const rule: Rule = { ...base, id: "no-lodash", type: "import", pattern: /^lodash/ };
    const content = "import a from \"react\";\nimport b from 'lodash/fp';\nconst c = require(`lodash`);";
    expect(run(rule, "a.ts", content).found).toEqual([
      "no-lodash@2:15 import b from 'lodash/fp';",
      "no-lodash@3:19 const c = require(`lodash`);",
    ]);
  });

  it("check: reports what the check reports, with its verdict", () => {
    const rule: Rule = {
      ...base,
      id: "short",
      type: "check",
      check: (ctx) => {
        if (ctx.file.ext !== "ts") return ctx.skipped();
        if (ctx.file.content.length > 3) ctx.violated(1, 1, "too long");
        return ctx.checked();
      },
    };
    expect(run(rule, "a.ts", "long").found).toEqual(["short@1:1 too long"]);
    expect(run(rule, "a.md", "long")).toMatchObject({ checked: false, found: [] });
  });

  it("applies suppressions, and reports bad and stale ones under their own ids, at the suppression", () => {
    const content = [
      "x as any; // doing-it-wrong-ignore no-x: other rule #1",
      "// doing-it-wrong-ignore no-as-any: legacy shim (#7)",
      "y as any",
      "// doing-it-wrong-ignore no-as-any",
      "z as any",
      "// doing-it-wrong-ignore no-as-any: because",
      "w as any",
      "// doing-it-wrong-ignore no-as-any: nothing left here (#8)",
      "",
      "",
      'const s = "// doing-it-wrong-ignore no-as-any: in a string (#9)";',
      "v as any",
    ].join("\n");
    expect(run(asAny, "a.ts", content).found).toEqual([
      "no-as-any@1:3 x as any; // doing-it-wrong-ignore no-x: other rule #1",
      "no-as-any@12:3 v as any",
      "no-as-any-missing-reason@4:1 // doing-it-wrong-ignore no-as-any",
      "no-as-any-missing-issue@6:1 // doing-it-wrong-ignore no-as-any: because",
      "no-as-any-unused-suppression@8:1 // doing-it-wrong-ignore no-as-any: nothing left here (#8)",
    ]);
    const derived = run(asAny, "a.ts", content)
      .violations.slice(2)
      .map((v) => v.rule);
    expect(derived.map((r) => [r.scold, r.guidance[0]?.slice(0, 20), r.category])).toEqual([
      ["A suppression must say why.", "Write the reason aft", "conventions"],
      ["A suppression must cite the issue that tracks it.", "Add the issue: `#123", "conventions"],
      ["This suppression no longer suppresses anything.", "Delete it: the code ", "conventions"],
    ]);
    expect(run(asAny, "a.ts", content, false).found).toHaveLength(4);
  });

  it("applies a whole-file suppression anywhere in its file, and only that", () => {
    const content = ["// doing-it-wrong-ignore-file no-as-any: generated (#3)", ...Array(20).fill(""), "x as any"];
    expect(run(asAny, "a.ts", content.join("\n")).found).toEqual([]);
    const header = ["// doing-it-wrong-ignore no-as-any: first only (#3)", "a as any", "", "", "", "b as any"];
    expect(run(asAny, "a.ts", header.join("\n")).found).toEqual(["no-as-any@6:3 b as any"]);
  });

  it("does not call a suppression stale when its rule threw", () => {
    const thrower: Rule = {
      ...base,
      id: "t",
      type: "check",
      check: () => {
        throw new Error("x");
      },
    };
    expect(run(thrower, "a.ts", "// doing-it-wrong-ignore t: r (#1)")).toMatchObject({ found: [], error: "x" });
  });

  it("import: places each violation at its own import, not at a comment that names it", () => {
    const rule: Rule = { ...base, id: "no-lodash", type: "import", pattern: /^lodash/ };
    const content = ['// we used "lodash" once', "", 'import a from "lodash";', 'import b from "lodash/fp";'].join(
      "\n",
    );
    expect(run(rule, "a.ts", content).found).toEqual([
      'no-lodash@3:15 import a from "lodash";',
      'no-lodash@4:15 import b from "lodash/fp";',
    ]);
  });
});

describe("ctx.ast with a path", () => {
  it("parses another loaded file once, and refuses one that is not loaded", async () => {
    await loadParser("oxc");
    // Fires where a file re-exports from a module that declares no exports of its own.
    const rule: Rule = {
      ...base,
      id: "follows",
      type: "check",
      ast: true,
      check(ctx) {
        for (const node of ctx.ast().program.body) {
          if (node.type !== "ExportAllDeclaration") continue;
          const target = ctx.ast(node.source.value.replace("./", ""));
          if (!target.program.body.some((n) => n.type.startsWith("Export")))
            ctx.violated(node.loc.start.line, 1, "empty");
        }
        return ctx.checked();
      },
    };
    const files = new Map(
      [
        ["index.ts", 'export * from "./a.ts";\nexport * from "./b.ts";'],
        ["a.ts", "export const a = 1;"],
        ["b.ts", "const b = 2;"],
        ["gone.ts", 'export * from "./missing.ts";'],
      ].map(([path, content]) => [path as string, fileMeta("/r", path as string, content as string)]),
    );
    const ws = workspace("/r", files, { requireIssue: true, parser: "oxc" });
    const index = files.get("index.ts");
    const gone = files.get("gone.ts");
    if (index === undefined || gone === undefined) throw new Error("setup");
    expect(evaluate(rule, index, ws).violations.map((v) => v.line)).toEqual([2]);
    expect(ws.ast(files.get("b.ts") ?? index)).toBe(ws.ast(files.get("b.ts") ?? index));
    expect(evaluate(rule, gone, ws).error).toContain('ctx.ast("missing.ts"): not a loaded file');
  });
});

describe("wantsTests", () => {
  const spec = fileMeta("/r", "a.spec.ts", "");
  const prod = fileMeta("/r", "a.ts", "");
  const rule = (tests?: "include" | "exclude" | "only"): Rule =>
    ({ ...base, id: "r", type: "pattern", pattern: /x/g, ...(tests ? { tests } : {}) }) as Rule;
  it("includes, excludes or isolates test files", () => {
    expect([wantsTests(rule(), spec), wantsTests(rule(), prod)]).toEqual([true, true]);
    expect([wantsTests(rule("exclude"), spec), wantsTests(rule("exclude"), prod)]).toEqual([false, true]);
    expect([wantsTests(rule("only"), spec), wantsTests(rule("only"), prod)]).toEqual([true, false]);
  });
});
