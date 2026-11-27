import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Parser } from "./ast.ts";
import { evaluate, wantsTests, workspace } from "./evaluate.ts";
import { fileMeta, matchesAny } from "./files.ts";
import type { Rule } from "./rule.ts";

/**
 * Rule fixtures: one file per scenario, `<rulesDir>/fixtures/<rule-id>__<scenario>.<ext>.fixture`.
 * The `.fixture` suffix keeps the type checker, the linter and the test runner away from code that
 * is wrong on purpose. The rule sees the file as `<scenario>.<ext>`, or at the path an `@path` line
 * names, and must report exactly as many violations as an `@expect` line says (default 0).
 * A directive is a comment line of its own (`// @expect 2`, ` * @path src/a.ts`), blanked before the
 * rule runs so it cannot match it; one written after code on the same line is refused, since
 * blanking it would hide that code.
 */

export const FIXTURE_DIR = "fixtures";
export const FIXTURE_SUFFIX = ".fixture";
const DIRECTIVE_LINES = 20;
const DIRECTIVE = /^\s*(?:\/\/+|#|--|<!--|\/\*+|\*)\s*@(expect|path)\s+(\S+)/;

export interface Fixture {
  ruleId: string;
  /** The fixture file, for messages. */
  source: string;
  /** Where the rule believes the file lives. */
  path: string;
  expect: number;
  content: string;
  /** 1-based lines in the directive area that mention `@expect` or `@path` but are not directives. */
  stray: number[];
}

export function parseFixture(source: string, name: string, text: string): Fixture {
  const stem = name.slice(0, -FIXTURE_SUFFIX.length);
  const split = stem.indexOf("__");
  const lines = text.split("\n");
  let expected = 0;
  let path = stem.slice(split + 2);
  const stray: number[] = [];
  lines.slice(0, DIRECTIVE_LINES).forEach((line, i) => {
    const [, kind, value] = DIRECTIVE.exec(line) ?? [];
    if (kind === undefined) {
      if (/@(?:expect|path)\b/.test(line)) stray.push(i + 1);
      return;
    }
    if (kind === "expect") expected = Number(value);
    else path = value as string;
    lines[i] = "";
  });
  return { ruleId: stem.slice(0, split), source, path, expect: expected, content: lines.join("\n"), stray };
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

export interface FixtureOptions {
  requireIssue: boolean;
  /** `[rules] include`: the files a rule without `files` looks at. */
  include: readonly string[];
  parser?: Parser;
}

/**
 * Problems with the rules' fixtures: a rule with none, or with none that fires (a rule that never
 * reports anything passes every tree, so one fixture must show it catching something); a fixture
 * for a rule that does not exist (or was skipped, which `known` says); a fixture at a path the rule
 * would never look at; a misplaced directive; and every count that disagrees with its `@expect`.
 */
export function checkFixtures(
  rules: readonly Rule[],
  fixtures: readonly Fixture[],
  known: ReadonlySet<string>,
  options: FixtureOptions,
): string[] {
  const byId = new Map(rules.map((r) => [r.id, r]));
  const coverage = rules.flatMap((rule) => {
    const own = fixtures.filter((f) => f.ruleId === rule.id);
    if (own.length === 0) return [`rule "${rule.id}" has no fixture`];
    return own.some((f) => f.expect > 0)
      ? []
      : [`rule "${rule.id}" has no fixture that fires: give one an \`@expect\` of 1 or more`];
  });
  const each = fixtures.flatMap((fixture) => {
    const rule = byId.get(fixture.ruleId);
    if (rule !== undefined) return checkFixture(rule, fixture, options);
    return known.has(fixture.ruleId) ? [] : [`${fixture.source}: no rule "${fixture.ruleId}"`];
  });
  return [...coverage, ...each];
}

/** One fixture against its rule. */
function checkFixture(rule: Rule, fixture: Fixture, options: FixtureOptions): string[] {
  const stray = fixture.stray.map(
    (line) => `${fixture.source}:${line}: put \`@expect\` and \`@path\` on comment lines of their own`,
  );
  const file = fileMeta("/fixture", fixture.path, fixture.content);
  const globs = rule.files ?? options.include;
  if (!wantsTests(rule, file) || !matchesAny(globs, fixture.path)) {
    const why = wantsTests(rule, file) ? `files: ${globs.join(", ")}` : `tests: ${rule.tests}`;
    return [...stray, `${fixture.source}: rule "${rule.id}" never looks at ${fixture.path} (${why})`];
  }
  const ws = workspace("/fixture", new Map([[file.relativePath, file]]), options);
  const { violations, error } = evaluate(rule, file, ws);
  if (error !== undefined) return [...stray, `${fixture.source}: rule "${rule.id}" threw: ${error}`];
  if (violations.length === fixture.expect) return stray;
  const found = violations.map((v) => `\n    ${v.line}:${v.column} ${v.rule.id}  ${v.snippet}`).join("");
  return [...stray, `${fixture.source}: expected ${fixture.expect} violation(s), found ${violations.length}${found}`];
}
