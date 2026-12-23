import { describe, expect, it } from "bun:test";

import { testRule } from "../../src/engine/test-rule.js";
import rule from "./version-in-changelog.rule.js";

const lines = async (changelog: Record<string, string>, pkg = '{\n  "version": "1.2.0"\n}') =>
  (await testRule(rule, { "package.json": pkg, ...changelog })).map((v) => v.line);

describe("version-in-changelog", () => {
  it("passes when the version has a dated heading, with or without unreleased changes above it", async () => {
    expect(await lines({ "CHANGELOG.md": "## Unreleased\n\n## 1.2.0 - 2026-01-31\n" })).toEqual([]);
    expect(await lines({ "CHANGELOG.md": "## 1.2.0 - 2026-01-31\n" })).toEqual([]);
    expect(await lines({ "CHANGELOG.md": "# Changelog\r\n\r\n## 1.2.0 - 2026-01-31\r\n" })).toEqual([]);
  });

  it.each(["## Unreleased", "## 1.2.0-rc.1 - 2026-01-31", "## 11.2.0 - 2026-01-31", "## 1.2.0", "- 1.2.0 is next"])(
    "fails when the changelog has only %p",
    async (heading) => {
      expect(await lines({ "CHANGELOG.md": `${heading}\n` })).toEqual([2]);
    },
  );

  it("fails without a changelog, and without a version", async () => {
    expect(await lines({})).toEqual([2]);
    expect(await lines({ "CHANGELOG.md": "## 1.2.0 - 2026-01-31\n" }, "{}")).toEqual([1]);
  });
});
