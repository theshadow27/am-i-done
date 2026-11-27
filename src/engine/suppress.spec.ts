import { describe, expect, it } from "bun:test";
import { suppressionAt } from "./suppress.ts";

const at = (text: string, line: number, requireIssue = true) =>
  suppressionAt(text.split("\n"), line, "no-x", { requireIssue });
const body = (comment: string) => ["1", "2", "3", "4", "5", "6", comment, "x", "x", "x"].join("\n");

describe("suppressionAt", () => {
  it("applies to its own line and the two below it", () => {
    const text = body("// doing-it-wrong-ignore no-x: legacy (#12)");
    expect(at(text, 7)).toEqual({ kind: "ok", reason: "legacy (#12)" });
    expect(at(text, 9).kind).toBe("ok");
    expect(at(text, 10).kind).toBe("none");
    expect(at(text, 6).kind).toBe("none");
  });

  it("applies to the whole file from the first five lines", () => {
    const text = ["# dotw-ignore no-x: generated file https://example.com/issues/4", ...Array(20).fill("x")].join("\n");
    expect(at(text, 20).kind).toBe("ok");
  });

  it.each([
    "// doing-it-wrong-ignore no-x: r #1",
    "/* @doing-it-wrong-ignore no-x: r #1 */",
    "<!-- not-doing-it-wrong no-x: r #1 -->",
    "-- DOTW-IGNORE no-x: r #1",
  ])("accepts %s", (comment) => expect(at(body(comment), 7)).toEqual({ kind: "ok", reason: "r #1" }));

  it("matches the rule id exactly", () => {
    expect(at(body("// dotw-ignore no-xy: r #1"), 7).kind).toBe("none");
    expect(at(body("const s = 'dotw-ignore no-x: r #1'"), 7).kind).toBe("none");
  });

  it("flags a missing reason, and under require_issue a reason that cites no issue", () => {
    expect(at(body("// dotw-ignore no-x"), 7).kind).toBe("missing-reason");
    expect(at(body("// dotw-ignore no-x: <reason>"), 7).kind).toBe("missing-reason");
    expect(at(body("// dotw-ignore no-x: because"), 7)).toEqual({ kind: "missing-issue", reason: "because" });
    expect(at(body("// dotw-ignore no-x: see a#1b"), 7).kind).toBe("missing-issue");
    expect(at(body("// dotw-ignore no-x: because"), 7, false)).toEqual({ kind: "ok", reason: "because" });
  });
});
