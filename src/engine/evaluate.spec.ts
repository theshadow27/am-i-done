import { describe, expect, it } from "bun:test";
import { evaluate, wantsTests, workspace } from "./evaluate.ts";
import { fileMeta } from "./files.ts";
import type { Rule } from "./rule.ts";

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

  it("applies suppressions, and reports bad ones under their own ids", () => {
    // Below the five header lines, so each suppression is line-level.
    const content = [
      "x as any; // doing-it-wrong-ignore no-x: other rule #1",
      ...Array(5).fill(""),
      "// dotw-ignore no-as-any: legacy shim (#7)",
      "y as any",
      "// dotw-ignore no-as-any",
      "z as any",
      "// dotw-ignore no-as-any: because",
      "w as any",
    ].join("\n");
    expect(run(asAny, "a.ts", content).found).toEqual([
      "no-as-any@1:3 x as any; // doing-it-wrong-ignore no-x: other rule #1",
      "no-as-any-missing-reason@10:3 z as any",
      "no-as-any-missing-issue@12:3 w as any",
    ]);
    const derived = run(asAny, "a.ts", content)
      .violations.slice(1)
      .map((v) => v.rule);
    expect(derived.map((r) => [r.scold, r.guidance[0]?.slice(0, 20), r.category])).toEqual([
      ["A suppression must say why.", "Write the reason aft", "conventions"],
      ["A suppression must cite the issue that tracks it.", "Add the issue: `#123", "conventions"],
    ]);
    expect(run(asAny, "a.ts", content, false).found).toHaveLength(2);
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
