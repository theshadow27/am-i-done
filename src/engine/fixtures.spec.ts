import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../testing.ts";
import { checkFixtures, loadFixtures, parseFixture } from "./fixtures.ts";
import type { Rule } from "./rule.ts";

const asAny: Rule = {
  id: "no-as-any",
  category: "conventions",
  scold: "no",
  guidance: ["fix"],
  type: "pattern",
  pattern: /\bas any\b/g,
};

describe("parseFixture", () => {
  it("reads the rule from the name, the path from the scenario, and blanks directives", () => {
    const fixture = parseFixture(
      "dir/no-as-any__cast.ts.fixture",
      "no-as-any__cast.ts.fixture",
      "// @expect 2\nx as any; y as any",
    );
    expect(fixture).toEqual({
      ruleId: "no-as-any",
      source: "dir/no-as-any__cast.ts.fixture",
      path: "cast.ts",
      expect: 2,
      content: "\nx as any; y as any",
    });
  });

  it("takes an @path, and defaults the count to zero", () => {
    const fixture = parseFixture("f", "r__x.ts.fixture", "/**\n * @path src/a/b.spec.ts\n */\nok");
    expect(fixture).toMatchObject({ path: "src/a/b.spec.ts", expect: 0, content: "/**\n\n */\nok" });
  });
});

describe("loadFixtures", () => {
  it("loads *.fixture files with a rule prefix from each dir's fixtures/", () => {
    using dir = tempDir();
    mkdirSync(join(dir.path, "fixtures"));
    for (const name of ["b__x.ts.fixture", "a__y.md.fixture", "README.md", "nounderscore.fixture"]) {
      writeFileSync(join(dir.path, "fixtures", name), "");
    }
    expect(loadFixtures([dir.path, join(dir.path, "missing")]).map((f) => f.ruleId)).toEqual(["a", "b"]);
  });
});

describe("checkFixtures", () => {
  const fx = (ruleId: string, path: string, expected: number, content: string) => ({
    ruleId,
    source: `${ruleId}__${path}.fixture`,
    path,
    expect: expected,
    content,
  });
  const check = (rules: Rule[], fixtures: ReturnType<typeof fx>[], known: string[] = []) =>
    checkFixtures(rules, fixtures, new Set(known), { requireIssue: true });

  it("passes fixtures whose counts match", () => {
    expect(check([asAny], [fx("no-as-any", "a.ts", 1, "x as any"), fx("no-as-any", "b.ts", 0, "x")])).toEqual([]);
  });

  it("reports a wrong count with what was found", () => {
    expect(check([asAny], [fx("no-as-any", "a.ts", 0, "x as any")])).toEqual([
      "no-as-any__a.ts.fixture: expected 0 violation(s), found 1\n    1:3 no-as-any  x as any",
    ]);
  });

  it("reports rules with no fixture, fixtures with no rule, and fixtures a rule never looks at", () => {
    const prodOnly: Rule = { ...asAny, id: "prod", tests: "exclude" };
    expect(
      check(
        [asAny, prodOnly],
        [fx("gone", "a.ts", 0, ""), fx("skipped", "a.ts", 0, ""), fx("prod", "a.spec.ts", 0, "")],
        ["skipped"],
      ),
    ).toEqual([
      'rule "no-as-any" has no fixture',
      'gone__a.ts.fixture: no rule "gone"',
      'prod__a.spec.ts.fixture: rule "prod" never looks at a.spec.ts (tests: exclude)',
    ]);
  });
});
