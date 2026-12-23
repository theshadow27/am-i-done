import { describe, expect, it } from "bun:test";

import { parseRecord, reviewHeader } from "./record.js";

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
    });
    expect(parseRecord(reviewHeader("PASS", SHA, "main", 0).join("\r\n"))).toMatchObject({
      disposition: "PASS",
      material: 0,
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
    for (const word of ["e.g.", "i.e.", "Note.", "OK.", "mix)"])
      expect(parseRecord(`${word} Disposition: PASS`)).toBeUndefined();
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

  it.each([
    ["a record below eight lines of text", `${"text\n".repeat(8)}**Disposition:** PASS\n${head}`, "must start"],
    ["a mark inside a line", `My verdict: **Disposition:** CHANGES_REQUESTED`, "must start"],
    ["a record in a list item", `- **Disposition:** CHANGES_REQUESTED\n- **Head:** ${SHA}`, "must start"],
    ["a record in a numbered list", `1. **Disposition:** CHANGES_REQUESTED\n2. **Head:** ${SHA}`, "must start"],
    ["a number in parentheses", "(1) Disposition: CHANGES_REQUESTED", "must start"],
    ["a lettered list", "a. **Disposition:** CHANGES_REQUESTED", "must start"],
    ["a lettered list in a numbered one", "1. (b) [x] Disposition: CHANGES_REQUESTED", "must start"],
    ["a roman list", "iii) Decision: merge", "must start"],
    ["other emphasis", `__Disposition:__ CHANGES_REQUESTED\n__Head:__ ${SHA}`, "must start"],
    ["no emphasis", "Disposition: CHANGES_REQUESTED", "must start"],
    ["bold tags in a heading", "## <b>Decision</b> : merge", "must start"],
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
    ["another decision", `**Decision:** ship it\n${head}\nwhy`, "only decision"],
    ["a decision with no reason", `# Decision\n**Decision:** merge\n${head}\n`, "reason"],
  ])("reports %s", (_name, body, why) => {
    expect(parseRecord(body)).toEqual({ kind: "malformed", why: expect.stringContaining(why) });
  });
});
