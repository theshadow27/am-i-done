import { describe, expect, it } from "bun:test";
import { join } from "node:path";

import { parseConfig } from "../src/config.js";
import { loadParser, type Parser } from "../src/engine/ast.js";
import { loadRules, runEngine } from "../src/engine/engine.js";
import { checkFixtures, loadFixtures } from "../src/engine/fixtures.js";
import { planStages } from "../src/stages/load.js";
import { today } from "../src/today.js";

/**
 * The gate runs only a few sample stages over this tree (`scripts/stages/`), and not every sample rule
 * (`[rules] skip` in done.toml). This spec file holds every sample to the built-ins' bar anyway: every sample rule loads and passes its fixtures
 * (one of which must fire) under both parsers, and every sample stage loads. And since a project
 * that copies them gets them all in its own tree, no sample rule may flag a sample.
 */
const config = parseConfig(
  `[rules]\nrecommended = false\ndirs = ["samples/rules"]\n[stages]\nrecommended = false\ndirs = ["samples/stages"]`,
  join(import.meta.dir, ".."),
);

describe("sample rules", () => {
  it.each(["typescript", "oxc"] satisfies Parser[])("load, and pass their fixtures under %s", async (parser) => {
    await loadParser(parser);
    const set = await loadRules(config);
    expect(set.rules.length).toBeGreaterThan(0);
    const options = { requireIssue: true, include: config.rules.include, parser };
    expect(checkFixtures(set.rules, loadFixtures(set.dirs), set.known, options)).toEqual([]);
  });
});

describe("the samples, copied into a project", () => {
  it("pass every sample rule", async () => {
    const result = await runEngine(config, await loadRules(config), {
      today: today(),
      paths: ["samples/rules", "samples/stages"],
    });
    const found = result.violations.map((v) => `${v.file}:${v.line} ${v.rule.id}  ${v.snippet}`);
    expect({ found, problems: result.problems }).toEqual({ found: [], problems: [] });
  });
});

describe("sample stages", () => {
  it("load", async () => {
    const { all } = await planStages(config, "default");
    expect(all.length).toBeGreaterThan(0);
  });
});
