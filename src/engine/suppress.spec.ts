import { describe, expect, it } from "bun:test";

import { covers, suppressions } from "./suppress.js";

const parse = (text: string, ext = "ts", requireIssue = true) => suppressions(text, ext, { requireIssue });

describe("suppressions", () => {
  it("reads line and whole-file suppressions, in any comment syntax", () => {
    const text = [
      "// doing-it-wrong-ignore no-x: legacy (#12)",
      "/* doing-it-wrong-ignore-file no-y: generated https://example.com/issues/4 */",
    ].join("\n");
    expect(parse(text)).toEqual([
      { line: 1, ruleId: "no-x", wholeFile: false, reason: "legacy (#12)" },
      { line: 2, ruleId: "no-y", wholeFile: true, reason: "generated https://example.com/issues/4" },
    ]);
    for (const [comment, ext] of [
      ["# doing-it-wrong-ignore no-x: r #1", "yaml"],
      ["<!-- doing-it-wrong-ignore no-x: r #1 -->", "md"],
      ["-- doing-it-wrong-ignore no-x: r #1", "sql"],
    ] as const)
      expect(parse(comment, ext)).toEqual([{ line: 1, ruleId: "no-x", wholeFile: false, reason: "r #1" }]);
  });

  it("in a script, reads only comments: the same words in a string are data", () => {
    expect(parse('const s = "// doing-it-wrong-ignore no-x: r (#1)";')).toEqual([]);
    expect(parse("const s = `\n// doing-it-wrong-ignore no-x: r (#1)\n`;")).toEqual([]);
    expect(parse("# doing-it-wrong-ignore no-x: r (#1)", "sh")).toHaveLength(1);
  });

  it("flags a missing reason, and under require_issue a reason that cites no issue", () => {
    const problem = (comment: string, requireIssue = true) => parse(comment, "ts", requireIssue)[0]?.problem;
    expect(problem("// doing-it-wrong-ignore no-x")).toBe("reason");
    expect(problem("// doing-it-wrong-ignore no-x: <reason>")).toBe("reason");
    for (const weak of ["because", "see a#1b", "#0", "https://x", "http://host"])
      expect(problem(`// doing-it-wrong-ignore no-x: ${weak}`)).toBe("issue");
    expect(problem("// doing-it-wrong-ignore no-x: because", false)).toBeUndefined();
  });
});

describe("covers", () => {
  const [line, file] = parse("\n\n// doing-it-wrong-ignore no-x: r #1\n// doing-it-wrong-ignore-file no-y: r #1") as [
    Parameters<typeof covers>[0],
    Parameters<typeof covers>[0],
  ];
  it("covers its own line and the two below it", () => {
    expect([2, 3, 4, 5, 6].map((n) => covers(line, "no-x", n))).toEqual([false, true, true, true, false]);
    expect(covers(line, "no-xy", 3)).toBe(false);
  });
  it("covers a whole file when it says so", () => {
    expect([1, 500].map((n) => covers(file, "no-y", n))).toEqual([true, true]);
  });
});
