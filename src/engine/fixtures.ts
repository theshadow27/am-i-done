import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Parser } from "./ast.ts";
import { evaluate, wantsTests, workspace } from "./evaluate.ts";
import { fileMeta } from "./files.ts";
import type { Rule } from "./rule.ts";

/**
 * Rule fixtures: one file per scenario, `<rulesDir>/fixtures/<rule-id>__<scenario>.<ext>.fixture`.
 * The `.fixture` suffix keeps the type checker, the linter and the test runner away from code that
 * is wrong on purpose. The rule sees the file as `<scenario>.<ext>`, or at the path an `@path` line
 * names, and must report exactly as many violations as an `@expect` line says (default 0).
 * Directive lines are blanked before the rule runs, so they cannot match it.
 */

export const FIXTURE_DIR = "fixtures";
export const FIXTURE_SUFFIX = ".fixture";
const DIRECTIVE_LINES = 20;

export interface Fixture {
  ruleId: string;
  /** The fixture file, for messages. */
  source: string;
  /** Where the rule believes the file lives. */
  path: string;
  expect: number;
  content: string;
}

export function parseFixture(source: string, name: string, text: string): Fixture {
  const stem = name.slice(0, -FIXTURE_SUFFIX.length);
  const split = stem.indexOf("__");
  const lines = text.split("\n");
  let expected = 0;
  let path = stem.slice(split + 2);
  lines.slice(0, DIRECTIVE_LINES).forEach((line, i) => {
    const count = /@expect\s+(\d+)/.exec(line)?.[1];
    const at = /@path\s+(\S+)/.exec(line)?.[1];
    if (count !== undefined) expected = Number(count);
    if (at !== undefined) path = at;
    if (count !== undefined || at !== undefined) lines[i] = "";
  });
  return { ruleId: stem.slice(0, split), source, path, expect: expected, content: lines.join("\n") };
}

/** Every fixture in `dirs`, by the rule it names. Files without `__` or the suffix are not fixtures. */
export function loadFixtures(dirs: readonly string[]): Fixture[] {
  return dirs.flatMap((dir) => {
    const fixtures = join(dir, FIXTURE_DIR);
    if (!existsSync(fixtures)) return [];
    return readdirSync(fixtures)
      .filter((name) => name.endsWith(FIXTURE_SUFFIX) && name.includes("__"))
      .sort()
      .map((name) => parseFixture(join(fixtures, name), name, readFileSync(join(fixtures, name), "utf8")));
  });
}

/**
 * Problems with the rules' fixtures: a rule with none, a fixture for a rule that does not exist (or
 * was skipped, which `known` says), a fixture the rule would never look at, and every count that
 * disagrees with its `@expect`.
 */
export function checkFixtures(
  rules: readonly Rule[],
  fixtures: readonly Fixture[],
  known: ReadonlySet<string>,
  options: { requireIssue: boolean; parser?: Parser },
): string[] {
  const problems: string[] = [];
  const byId = new Map(rules.map((r) => [r.id, r]));
  for (const rule of rules) {
    if (!fixtures.some((f) => f.ruleId === rule.id)) problems.push(`rule "${rule.id}" has no fixture`);
  }
  for (const fixture of fixtures) {
    const rule = byId.get(fixture.ruleId);
    if (rule === undefined) {
      if (!known.has(fixture.ruleId)) problems.push(`${fixture.source}: no rule "${fixture.ruleId}"`);
      continue;
    }
    const file = fileMeta("/fixture", fixture.path, fixture.content);
    if (!wantsTests(rule, file)) {
      problems.push(`${fixture.source}: rule "${rule.id}" never looks at ${fixture.path} (tests: ${rule.tests})`);
      continue;
    }
    const { violations, error } = evaluate(
      rule,
      file,
      workspace("/fixture", new Map([[file.relativePath, file]]), options),
    );
    if (error !== undefined) problems.push(`${fixture.source}: rule "${rule.id}" threw: ${error}`);
    else if (violations.length !== fixture.expect) {
      const found = violations.map((v) => `\n    ${v.line}:${v.column} ${v.rule.id}  ${v.snippet}`).join("");
      problems.push(`${fixture.source}: expected ${fixture.expect} violation(s), found ${violations.length}${found}`);
    }
  }
  return problems;
}
