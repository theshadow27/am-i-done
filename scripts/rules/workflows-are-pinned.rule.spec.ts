import { describe, expect, it } from "bun:test";

import { parseConfig } from "../../src/config.js";
import { loadRules } from "../../src/engine/engine.js";
import { checkFixtures, loadFixtures } from "../../src/engine/fixtures.js";
import { testRule } from "../../src/engine/test-rule.js";
import rule from "./workflows-are-pinned.rule.js";

describe("workflows-are-pinned", () => {
  it("passes its fixtures", async () => {
    // The gate checks them too, in a process whose coverage nothing measures.
    const config = parseConfig("[rules]\nrecommended = false", process.cwd());
    const { rules, dirs, known } = await loadRules(config);
    const own = rules.filter((r) => r.id === rule.id);
    const fixtures = loadFixtures(dirs).filter((f) => f.ruleId === rule.id);
    expect(fixtures.length).toBeGreaterThan(1);
    expect(checkFixtures(own, fixtures, known, { requireIssue: true, include: config.rules.include })).toEqual([]);
  });

  it("points at the line a violation starts on", async () => {
    const found = await testRule(rule, {
      ".github/workflows/a.yml": [
        "steps:",
        "  # - uses: a/b@v1",
        "  - uses: a/b@v1",
        "  - uses: a/b@v1",
        "  - run: |",
        "      npm i \\",
        "        -g x",
        "  - run: >",
        "      echo ok &&",
        "      npm i -g",
        "      y",
        '  - run: "npm i\\t-g z"',
      ].join("\n"),
    });
    expect(found.map((v) => `${v.line}:${v.column}`)).toEqual(["3:11", "4:11", "6:7", "9:7", "1:1"]);
  });
});
