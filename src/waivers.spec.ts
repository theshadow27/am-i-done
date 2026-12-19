import { describe, expect, it } from "bun:test";

import { addDays, citesIssue, WARN_MAX_DAYS, warnUntilProblems } from "./waivers.js";

describe("citesIssue", () => {
  it("takes #123 or a link with a path, and nothing weaker", () => {
    for (const ok of ["#12", "fix (#3)", "https://github.com/o/r/issues/1"]) expect(citesIssue(ok)).toBe(true);
    for (const weak of ["", "later", "a#1", "#0", "https://x", "http://host/"]) expect(citesIssue(weak)).toBe(false);
  });
});

describe("addDays", () => {
  it("crosses months and years", () => {
    expect(addDays("2026-11-27", 90)).toBe("2027-02-25");
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
  });
});

describe("warnUntilProblems", () => {
  const at = { today: "2026-11-27", requireIssue: true };
  it("allows a date up to the limit with a cited reason", () => {
    expect(warnUntilProblems("s", undefined, at)).toEqual([]);
    expect(warnUntilProblems("s", { date: addDays(at.today, WARN_MAX_DAYS), reason: "#1" }, at)).toEqual([]);
  });
  it("names a date past the limit and a reason without an issue", () => {
    expect(warnUntilProblems("s", { date: "2027-02-26", reason: "soon" }, at)).toEqual([
      "s: warnUntil 2027-02-26 is more than 90 days away (latest 2027-02-25)",
      "s: warnUntil's reason must cite an issue (#123 or a URL)",
    ]);
    expect(warnUntilProblems("s", { date: "2027-01-01", reason: "soon" }, { ...at, requireIssue: false })).toEqual([]);
  });
});
