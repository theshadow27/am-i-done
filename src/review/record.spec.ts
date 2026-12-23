import { describe, expect, it } from "bun:test";

import { asksForChanges, parseRecord, readVerdict, reviewHeader } from "./record.js";

const SHA = "a".repeat(40);
const head = `**Head:** \`${SHA}\`\n**Base:** \`main\``;

describe("parseRecord", () => {
  it("reads what reviewHeader writes", () => {
    const body = ["# Unshared-priors review of #12", "", ...reviewHeader("CHANGES_REQUESTED", SHA, "main", 3)].join(
      "\n",
    );
    expect(parseRecord(body)).toEqual({
      kind: "review",
      disposition: "CHANGES_REQUESTED",
      sha: SHA,
      base: "main",
      material: 3,
      reviewers: [],
    });
    expect(parseRecord(reviewHeader("PASS", SHA, "main", 0, ["claude", "Codex"]).join("\r\n"))).toMatchObject({
      disposition: "PASS",
      material: 0,
      reviewers: ["claude", "codex"],
    });
  });

  it("reads a record without a count, and a decision with its reason", () => {
    expect(parseRecord(`**Disposition:** PASS\n${head}`)).toMatchObject({ kind: "review", material: undefined });
    expect(parseRecord(`**Decision:** merge\n${head}\n\nThe finding is wrong: the input is never empty.`)).toEqual({
      kind: "decision",
      sha: SHA,
      base: "main",
    });
  });

  it("ignores ordinary comments, and a record quoted or placed further down", () => {
    expect(parseRecord("Looks good")).toBeUndefined();
    expect(parseRecord(`> **Disposition:** PASS\n> ${head}`)).toBeUndefined();
    expect(parseRecord(`${"text\n".repeat(8)}> **Disposition:** PASS\n> ${head}`)).toBeUndefined();
    expect(parseRecord("The disposition: unclear. My decision is to wait.")).toBeUndefined();
    expect(parseRecord("> __Disposition:__ PASS\n\n`Decision: merge` is the form.")).toBeUndefined();
    expect(parseRecord(`Start it with \`**Disposition:** PASS\`.`)).toBeUndefined();
    for (const fence of ["```", "~~~~"])
      expect(parseRecord(`Like this:\n${fence}md\n**Disposition:** PASS\n${head}\n${fence}\nthanks`)).toBeUndefined();
  });

  it("reads the fields as leniently as Markdown shows them", () => {
    const body = `  **disposition**: CHANGES_REQUESTED\n **Head**: ${SHA}\n**base:** main`;
    expect(parseRecord(body)).toMatchObject({ kind: "review", disposition: "CHANGES_REQUESTED" });
  });

  it("lets the findings below a record name a mark in their text", () => {
    const body = `**Disposition:** PASS\n${head}${"\n".repeat(8)}- the **Decision:** merge line is unclear`;
    expect(parseRecord(body)).toMatchObject({ kind: "review", disposition: "PASS" });
  });

  // One rule, so one table: what may stand before a verdict, and what makes the line ordinary text.
  const PASSED = `**Disposition:** PASS\n${head}\n\n`;
  it.each([
    "Disposition: CHANGES_REQUESTED",
    "disposition : CHANGES_REQUESTED",
    "__Disposition:__ CHANGES_REQUESTED",
    "__Disposition__: CHANGES_REQUESTED",
    "- __Disposition:__ CHANGES_REQUESTED",
    "+ Disposition: CHANGES_REQUESTED",
    "| Disposition: CHANGES_REQUESTED |",
    "\tDisposition: CHANGES_REQUESTED",
    "## <b>Decision</b> : merge",
    "<p>Disposition<br>: CHANGES_REQUESTED",
    "1. Disposition: CHANGES_REQUESTED",
    "1) Disposition: CHANGES_REQUESTED",
    "(1) Disposition: CHANGES_REQUESTED",
    "(1). Disposition: CHANGES_REQUESTED",
    "1.2. Disposition: CHANGES_REQUESTED",
    "a. Disposition: CHANGES_REQUESTED",
    "(B) Disposition: CHANGES_REQUESTED",
    "iii) Decision: merge",
    "xviii) Decision: merge",
    "- [ ] Disposition: CHANGES_REQUESTED",
    "- [x] Disposition: CHANGES_REQUESTED",
    "- [X] Disposition: CHANGES_REQUESTED",
    "1. (b) [X] Disposition: CHANGES_REQUESTED",
    "\u2192 Disposition: CHANGES_REQUESTED",
    '"Disposition: CHANGES_REQUESTED"',
    "- > Disposition: CHANGES_REQUESTED",
    "Verdict: CHANGES_REQUESTED",
    "VERDICT: CHANGES_REQUESTED",
    "verdict : changes requested",
    "**VERDICT: CHANGES_REQUESTED**",
    "**Verdict:** CHANGES_REQUESTED",
    "**Verdict**: `CHANGES_REQUESTED`",
    "## Verdict: CHANGES_REQUESTED",
    "### 2. __Verdict:__ CHANGES_REQUESTED",
    "- Verdict: CHANGES_REQUESTED",
    "Verdict: PASS",
  ])("takes %j for a verdict, alone and below a pass", (line) => {
    expect(parseRecord(line)).toMatchObject({ why: expect.stringContaining("must start") });
    expect(parseRecord(PASSED + line)).toMatchObject({ why: expect.stringContaining("more than one") });
  });

  it.each([
    "e.g. Disposition: PASS",
    "i.e. Disposition: PASS",
    "Note. Disposition: PASS",
    "OK. Decision: merge",
    "pass. Disposition: PASS",
    "a. b. Disposition: PASS",
    "A decision: we wait",
    "The disposition: unclear",
    "My decision is to wait",
    "\u00c9. Disposition: PASS",
    "Disposition PASS",
    "Dispositions: PASS",
    "> Disposition: PASS",
    "  > - __Disposition:__ PASS",
    "`Disposition: PASS`",
    "- `Decision: merge` is the form",
    "<!-- Disposition: PASS -->",
    "The verdict: unclear",
    "My verdict is to wait",
    "Verdict PASS",
    "Verdicts: PASS",
    "e.g. Verdict: PASS",
    "The verdict was that the changes requested earlier are in.",
    "> Verdict: CHANGES_REQUESTED",
    "`Verdict: CHANGES_REQUESTED` was not read.",
    "the verdict `CHANGES_REQUESTED` blocks",
    "| Reviewer | Verdict | Material |",
  ])("takes %j for text, alone and below a pass", (line) => {
    expect(parseRecord(line)).toBeUndefined();
    expect(parseRecord(PASSED + line)).toMatchObject({ kind: "review", disposition: "PASS" });
  });

  it.each([
    ["a record below eight lines of text", `${"text\n".repeat(8)}**Disposition:** PASS\n${head}`, "must start"],
    ["a mark inside a line", `My verdict: **Disposition:** CHANGES_REQUESTED`, "must start"],
    ["a record in a list item", `- **Disposition:** CHANGES_REQUESTED\n- **Head:** ${SHA}`, "must start"],
    ["other emphasis", `__Disposition:__ CHANGES_REQUESTED\n__Head:__ ${SHA}`, "must start"],
    [
      "a second verdict in a list below a pass",
      `**Disposition:** PASS\n${head}\n\n- **Disposition:** CHANGES_REQUESTED\n- **Head:** ${SHA}`,
      "more than one",
    ],
    [
      "a second verdict in other emphasis far below a pass",
      `**Disposition:** PASS\n${head}${"\n".repeat(9)}1. __Disposition__: CHANGES_REQUESTED`,
      "more than one",
    ],
    ["an indented record", `    **Disposition:** PASS\n${head}`, "must start"],
    ["a record in a fence never closed", `\`\`\`\n**Disposition:** PASS\n${head}`, "must start"],
    ["a record under a code block", `\`\`\`\nx\n\`\`\`\n**Disposition:** PASS\n${head}`, "must start"],
    [
      "a second verdict further down",
      `**Disposition:** PASS\n${head}${"\n".repeat(8)}**Decision:** merge`,
      "more than one",
    ],
    ["text above the record", `They posted this:\n**Disposition:** PASS\n${head}`, "must start its comment"],
    ["a record in an HTML comment", `<!--\n**Disposition:** PASS\n${head}\n-->`, "must start its comment"],
    ["a decision whose only text is a count", `**Decision:** merge\n${head}\n**Material:** 1`, "reason"],
    ["an unknown disposition", `**Disposition:** Pass\n${head}`, "not one of"],
    ["two dispositions", `**Disposition:** PASS\n**Disposition:** PASS\n${head}`, "more than one"],
    ["no head", "**Disposition:** PASS", "40-character"],
    ["an abbreviated head", "**Disposition:** PASS\n**Head:** `abc1234`", "40-character"],
    ["two heads", `**Disposition:** PASS\n${head}\n${head}`, "40-character"],
    ["no base", `**Disposition:** PASS\n**Head:** ${SHA}`, "**Base:**"],
    ["an empty base", `**Disposition:** PASS\n**Head:** ${SHA}\n**Base:**`, "**Base:**"],
    ["two bases", `**Disposition:** PASS\n${head}\n**Base:** other`, "**Base:**"],
    ["a count that is not a number", `**Disposition:** PASS\n${head}\n**Material:** none`, "whole number"],
    ["a pass with material issues", `**Disposition:** PASS\n${head}\n**Material:** 2`, "PASS with material"],
    ["a count on a review with no verdict", `**Disposition:** NO_VERDICT\n${head}\n**Material:** 1`, "NO_VERDICT with"],
    ["a change request after other words", "Round 2, their verdict: CHANGES_REQUESTED", "must start"],
    ["a change request without a colon", "The verdict is CHANGES_REQUESTED.", "must start"],
    ["a change request below its heading", "## Verdict\n\n`CHANGES_REQUESTED`\n\nIt throws.", "must start"],
    ["a reviewer without a name", `**Disposition:** PASS\n${head}\n**Reviewer:** , claude`, "**Reviewer:**"],
    ["a reviewer that is not a name", `**Disposition:** PASS\n${head}\n**Reviewer:** the other one`, "**Reviewer:**"],
    ["two reviewer lines", `**Disposition:** PASS\n${head}\n**Reviewer:** a\n**Reviewer:** b`, "**Reviewer:**"],
    ["another decision", `**Decision:** ship it\n${head}\nwhy`, "only decision"],
    ["a decision with no reason", `# Decision\n**Decision:** merge\n${head}\n`, "reason"],
  ])("reports %s", (_name, body, why) => {
    expect(parseRecord(body)).toEqual({ kind: "malformed", why: expect.stringContaining(why) });
  });
});

describe("asksForChanges", () => {
  const second = (verdict: string) =>
    `## Second review, round 2: someone, with a checkout of \`61eede6\`\n\n${verdict}\n\n**Material.** It throws.`;

  it.each([
    "Verdict: CHANGES_REQUESTED",
    "**VERDICT: CHANGES_REQUESTED**",
    "**Verdict:** `CHANGES_REQUESTED`",
    "## Verdict\n\nCHANGES_REQUESTED",
    "Verdict: request changes",
    "Verdict: blocked, see below",
    "Verdict: FAIL",
    "Their verdict: CHANGES_REQUESTED",
    "**Disposition:** CHANGES_REQUESTED",
  ])("finds a change request in %j, and the commits its comment names", (verdict) => {
    expect(asksForChanges(second(verdict))).toEqual({ reviewers: [], commits: ["61eede6"] });
  });

  it.each([
    "Verdict: PASS",
    "Verdict: PASS, and nothing blocks",
    "Verdict: no changes requested",
    "The changes requested in round 1 are in. No verdict yet.",
    "> Verdict: CHANGES_REQUESTED",
    "```\nVerdict: CHANGES_REQUESTED\n```",
    "**Disposition:** LGTM",
  ])("finds none in %j", (verdict) => {
    expect(asksForChanges(second(verdict))).toBeUndefined();
  });

  it("names the reviewers of a record that cannot be read", () => {
    const body = `**Disposition:** CHANGES_REQUESTED\n**Head:** \`abc1234\`\n**Reviewer:** Codex`;
    expect(asksForChanges(body)).toEqual({ reviewers: ["codex"], commits: ["abc1234"] });
    expect(asksForChanges(`${body}, the other one`)).toMatchObject({ reviewers: [] });
  });
});

describe("readVerdict", () => {
  it.each([
    ["Verdict: PASS", "PASS"],
    ["**VERDICT: PASS**", "PASS"],
    ["- **Verdict:** `PASS`.", "PASS"],
    ["Verdict: CHANGES_REQUESTED", "CHANGES_REQUESTED"],
    ["## Verdict\n\nCHANGES_REQUESTED", "CHANGES_REQUESTED"],
    ["It should PASS.", undefined],
    ["> Verdict: PASS", undefined],
    ["Verdict: PASS, once the loop ends", undefined],
    ["Verdict: PASS\nVerdict: unclear", undefined],
    ["Verdict: PASS\n\nVerdict: CHANGES_REQUESTED", undefined],
  ])("reads %j as %p", (text, verdict) => {
    expect(readVerdict(`# Review\n\n${text}\n\nMore text.`)).toBe(verdict as ReturnType<typeof readVerdict>);
  });
});
