import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { Parser } from "./ast.js";
import { evaluate, type Evaluation, wantsTests, workspace } from "./evaluate.js";
import { fileMeta, matchesAny } from "./files.js";
import type { FileMeta, Rule } from "./rule.js";

/**
 * Rule fixtures: one file per scenario, `<rulesDir>/fixtures/<rule-id>__<scenario>.<ext>.fixture`.
 * The `.fixture` suffix keeps the type checker, the linter and the test runner away from code that
 * is wrong on purpose. The rule sees the file as `<scenario>.<ext>`, or at the path an `@path` line
 * names, and must report exactly as many violations as an `@expect` line says (default 0).
 * A directive is a comment line of its own (`// @expect 2`, ` * @path src/a.ts`), blanked before the
 * rule runs so it cannot match it; one written after code on the same line is refused, since
 * blanking it would hide that code.
 *
 * A rule that looks across files gets a scenario instead: a directory `<rule-id>__<scenario>/`
 * holding a small project, each file at its path with the suffix added
 * (`packages/app/package.json.fixture`). The rule sees every file of the scenario, and each file it
 * looks at must report its own `@expect`. A file it does not look at is context and expects nothing.
 * The workspace is in memory, so the import graph resolves relative imports only: a rule that
 * follows package names reads them from the scenario's package.json files.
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
  /** The scenario directory this file belongs to; its files are checked together. */
  scenario?: string;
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

/**
 * Every fixture in `dirs`, by the rule it names: single files, and the files of each scenario
 * directory. Names without `__`, and files without the suffix, are not fixtures.
 */
export function loadFixtures(dirs: readonly string[]): Fixture[] {
  return dirs.flatMap((dir) => {
    const fixtures = join(dir, FIXTURE_DIR);
    if (!existsSync(fixtures)) return [];
    return readdirSync(fixtures)
      .filter((name) => name.includes("__"))
      .sort()
      .flatMap((name) => {
        const source = join(fixtures, name);
        if (statSync(source).isDirectory()) return loadScenario(source, name);
        return name.endsWith(FIXTURE_SUFFIX) ? [parseFixture(source, name, readFileSync(source, "utf8"))] : [];
      });
  });
}

/** A scenario directory's files, each at its path inside the directory. */
function loadScenario(dir: string, name: string): Fixture[] {
  const ruleId = name.slice(0, name.indexOf("__"));
  const scenario = dir;
  const paths = [...new Bun.Glob(`**/*${FIXTURE_SUFFIX}`).scanSync({ cwd: dir, dot: true })].sort();
  if (paths.length === 0) throw new Error(`${dir}: a scenario with no *${FIXTURE_SUFFIX} files`);
  return paths.map((path) => {
    const source = join(dir, path);
    return { ...parseFixture(source, `${ruleId}__${path}`, readFileSync(source, "utf8")), scenario };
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
 * reports anything passes every tree, so one fixture must show it catching something); an anchor
 * that finds its marker in none of the rule's fixtures (they are the tree it was written for); a
 * fixture for a rule that does not exist (or was skipped, which `known` says); a fixture at a path
 * the rule would never look at; a misplaced directive; and every count that disagrees with its
 * `@expect`.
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
  const anchors = rules.flatMap((rule) => {
    const own = fixtures.filter((f) => f.ruleId === rule.id);
    const tree = new Map(own.map((f) => [f.path, fileMeta("/fixture", f.path, f.content)]));
    return (rule.anchors ?? []).flatMap((anchor, i) =>
      own.length === 0 || anchor(tree)
        ? []
        : [`rule "${rule.id}": anchor ${i + 1} finds its marker in none of the rule's fixtures`],
    );
  });
  const groups = Map.groupBy(fixtures, (f) => f.scenario ?? f.source);
  const each = [...groups.entries()].flatMap(([name, group]) => {
    const first = group[0] as Fixture;
    const rule = byId.get(first.ruleId);
    if (rule === undefined) return known.has(first.ruleId) ? [] : [`${name}: no rule "${first.ruleId}"`];
    return first.scenario === undefined
      ? checkFixture(rule, first, options)
      : checkScenario(rule, name, group, options);
  });
  return [...coverage, ...anchors, ...each];
}

const strayLines = (fixture: Fixture): string[] =>
  fixture.stray.map((line) => `${fixture.source}:${line}: put \`@expect\` and \`@path\` on comment lines of their own`);

/** A scenario's files against its rule, in one workspace. */
function checkScenario(rule: Rule, name: string, group: readonly Fixture[], options: FixtureOptions): string[] {
  const globs = rule.files ?? options.include;
  // A real run loads only `[rules] include` and the rules' own `files`, so a scenario file outside
  // both would let the rule see something it never sees in a project.
  const loadable = [...options.include, ...(rule.files ?? [])];
  const all = group.map((fixture) => ({ fixture, file: fileMeta("/fixture", fixture.path, fixture.content) }));
  const metas = all.filter(({ file }) => matchesAny(loadable, file.relativePath));
  const ws = workspace("/fixture", new Map(metas.map(({ file }) => [file.relativePath, file])), options);
  const seen = (file: FileMeta) => wantsTests(rule, file) && matchesAny(globs, file.relativePath);
  const problems = group.flatMap(strayLines);
  for (const { fixture } of all.filter((m) => !metas.includes(m)))
    problems.push(
      `${fixture.source}: a run never loads ${fixture.path} for rule "${rule.id}": it matches neither [rules] include nor the rule's files`,
    );
  if (!metas.some(({ file }) => seen(file)))
    problems.push(`${name}: rule "${rule.id}" looks at none of its files (files: ${globs.join(", ")})`);
  for (const { fixture, file } of metas) {
    if (seen(file)) problems.push(...compare(rule, fixture, evaluate(rule, file, ws)));
    else if (fixture.expect > 0)
      problems.push(`${fixture.source}: rule "${rule.id}" never looks at ${fixture.path}, so it can expect nothing`);
  }
  return problems;
}

/** One fixture against its rule. */
function checkFixture(rule: Rule, fixture: Fixture, options: FixtureOptions): string[] {
  const stray = strayLines(fixture);
  const file = fileMeta("/fixture", fixture.path, fixture.content);
  const globs = rule.files ?? options.include;
  if (!wantsTests(rule, file) || !matchesAny(globs, fixture.path)) {
    const why = wantsTests(rule, file) ? `files: ${globs.join(", ")}` : `tests: ${rule.tests}`;
    return [...stray, `${fixture.source}: rule "${rule.id}" never looks at ${fixture.path} (${why})`];
  }
  const ws = workspace("/fixture", new Map([[file.relativePath, file]]), options);
  return [...stray, ...compare(rule, fixture, evaluate(rule, file, ws))];
}

/** What one evaluation got wrong against its fixture's `@expect`. */
function compare(rule: Rule, fixture: Fixture, { violations, error }: Evaluation): string[] {
  if (error !== undefined) return [`${fixture.source}: rule "${rule.id}" threw: ${error}`];
  if (violations.length === fixture.expect) return [];
  const found = violations.map((v) => `\n    ${v.line}:${v.column} ${v.rule.id}  ${v.snippet}`).join("");
  return [`${fixture.source}: expected ${fixture.expect} violation(s), found ${violations.length}${found}`];
}
