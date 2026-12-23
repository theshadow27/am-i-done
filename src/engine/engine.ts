import { existsSync } from "node:fs";
import { basename, join, relative } from "node:path";

import { z } from "zod";

import { type Config, DEFAULT_INCLUDE } from "../config.js";
import { discoverSpecs } from "../discover-specs.js";
import { ID, loadModules } from "../modules.js";
import { byClass, TEST_CLASSES } from "../test-classes.js";
import { today } from "../today.js";
import { warnUntilProblems, warnUntilSchema } from "../waivers.js";
import { chooseParser, loadParser, type Parser } from "./ast.js";
import { type ClassSpecs, evaluate, wantsTests, type Workspace, workspace } from "./evaluate.js";
import { listFiles, matchesAny } from "./files.js";
import { checkFixtures, FIXTURE_DIR, loadFixtures } from "./fixtures.js";
import { type GraphCache, openGraphCache } from "./graph-cache.js";
import type { FileMeta, Rule, Violation } from "./rule.js";

/** Where the built-in rules live. */
export const BUILTIN_RULES = join(import.meta.dir, "..", "rules");

const fn = z.custom<() => unknown>((v) => typeof v === "function", "expected a function");
const globalRegex = z.instanceof(RegExp).refine((re) => re.global, "needs the g flag: matches are found with matchAll");
const base = {
  id: z.string().regex(ID, "kebab-case: lowercase letters, digits and single dashes"),
  category: z.string().min(1),
  scold: z.string().min(1),
  // An empty entry is a paragraph break between steps.
  guidance: z.array(z.string()).min(1),
  documentation: z.string().min(1).optional(),
  files: z.array(z.string().min(1)).min(1).optional(),
  tests: z.enum(["include", "exclude", "only"]).optional(),
  testClass: z.enum(TEST_CLASSES).optional(),
  expected: z.number().int().nonnegative().optional(),
  anchors: z.array(fn).min(1).optional(),
  warnUntil: warnUntilSchema.optional(),
};
const ruleSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...base, type: z.literal("check"), check: fn, ast: z.boolean().optional() }),
  z.strictObject({
    ...base,
    type: z.literal("pattern"),
    pattern: globalRegex,
    scope: z.enum(["code", "comments", "all"]).optional(),
  }),
  z.strictObject({ ...base, type: z.literal("import"), pattern: z.instanceof(RegExp) }),
]) as unknown as z.ZodType<Rule>;

export interface RuleSet {
  rules: Rule[];
  /** The directories the rules came from; their `fixtures/` hold the fixtures. */
  dirs: string[];
  /** Every rule id defined, including skipped ones. */
  known: Set<string>;
  /** Ids of the rules that came from the built-in directory. */
  builtin: Set<string>;
  /** Rule files that failed to load, by file. A full run fails on them; the other rules still run. */
  failed: Array<{ file: string; reason: string }>;
}

/** The built-in rules (when recommended) and the project's, minus `[rules] skip`. A project rule may not reuse a built-in's id. */
export async function loadRules(config: Config, builtinDir: string = BUILTIN_RULES): Promise<RuleSet> {
  const { recommended, dirs, skip, categories } = config.rules;
  const roots = [...(recommended ? [builtinDir] : []), ...dirs.map((d) => join(config.root, d))];
  const failed: RuleSet["failed"] = [];
  const loaded = await loadModules(roots, "rule", ruleSchema, config.root, failed);
  // A rule that failed to load still owns its fixtures, by its file name, so they do not also fail.
  const known = new Set([...loaded.map((m) => m.value.id), ...failed.map((f) => basename(f.file, ".rule.ts"))]);
  const waiver = { today: today(), requireIssue: config.suppression.require_issue };
  const skipped = new Set(skip.map((s) => s.id));
  // Before anything asks whether a run needs a parser: with no such class, its rule is not there.
  const classless = loaded.filter((m) => m.value.testClass !== undefined && !config.tests[m.value.testClass]);
  const isBuiltin = (path: string) => path.startsWith(`${builtinDir}/`);
  const problems = [
    ...classless
      .filter((m) => !isBuiltin(m.path) && !skipped.has(m.value.id))
      .map((m) => `${m.file}: testClass "${m.value.testClass}", but done.toml has no [tests.${m.value.testClass}]`),
    ...[...skipped].filter((id) => !known.has(id)).map((id) => `[rules] skip names unknown rule "${id}"`),
    ...loaded.flatMap((m) => warnUntilProblems(m.file, m.value.warnUntil, waiver)),
    ...loaded
      .filter((m) => !(m.value.category in categories))
      .map((m) => `${m.file}: category "${m.value.category}" is not one of ${Object.keys(categories).join(", ")}`),
  ];
  if (problems.length > 0) throw new Error(problems.join("\n"));
  const rules = loaded.filter((m) => !skipped.has(m.value.id) && !classless.includes(m)).map((m) => m.value);
  const builtin = new Set(loaded.filter((m) => isBuiltin(m.path)).map((m) => m.value.id));
  return { rules: rules.sort((a, b) => a.id.localeCompare(b.id)), dirs: roots, known, builtin, failed };
}

export interface EngineOptions {
  /** Only these rules. */
  only?: readonly string[];
  /** Only files at or under these paths, relative to the root (`""` is the root). Each must match a file. */
  paths?: readonly string[];
  /** Today, `YYYY-MM-DD`, for `warnUntil`. */
  today: string;
  /** The clock rule timings are measured on, in ms. Default `performance.now`. */
  now?: () => number;
}

/** Wall time of one file under one rule. */
export interface FileTiming {
  path: string;
  ms: number;
}

/** Wall time of one rule over the files it visits. */
export interface RuleTiming {
  id: string;
  ms: number;
  /** Files the rule's globs and `tests` setting selected. */
  visited: number;
  /** Files the rule `checked()`. */
  checked: number;
  /** The slowest files, longest first. */
  slowest: FileTiming[];
}

export interface EngineResult {
  violations: Violation[];
  /** Violations of rules whose `warnUntil` date has not come. */
  warnings: Violation[];
  /** Dead rules, drifted anchors, and broken fixtures: each fails the run. */
  problems: string[];
  rules: Rule[];
  files: number;
  timings: RuleTiming[];
}

/**
 * Run the rules over the project. A filtered run (by rule or by path) checks what it was asked to
 * and skips the liveness floor, which only means something over the whole tree. Fixtures are
 * checked on every run, for every rule run: they are fast, and a rule whose fixtures fail cannot be
 * trusted to have passed the tree.
 */
export async function runEngine(config: Config, set: RuleSet, options: EngineOptions): Promise<EngineResult> {
  const unknown = (options.only ?? []).filter((id) => !set.rules.some((r) => r.id === id));
  if (unknown.length > 0) throw new Error(`no rule named ${unknown.map((id) => `"${id}"`).join(", ")}`);
  const rules = options.only ? set.rules.filter((r) => options.only?.includes(r.id)) : set.rules;
  const paths = options.paths?.map((p) => p.replace(/\/+$/, ""));
  const listed = listFiles(config.root);
  const cache = openGraphCache(config.root, config.run.out_dir, listed);
  const files = await loadProject(config, set, rules, paths, listed, cache);
  const parser = rules.some((r) => r.type === "check" && r.ast)
    ? chooseParser(config.rules.parser, config.root)
    : undefined;
  if (parser !== undefined) await loadParser(parser);
  const requireIssue = config.suppression.require_issue;
  const ws = workspace(config.root, files, {
    requireIssue,
    ...(parser === undefined ? {} : { parser }),
    build: () => cache.graph(files),
    testClasses: config.tests,
  });
  const classes = rules.some((r) => r.testClass !== undefined)
    ? byClass(discoverSpecs(config.root), config.tests)
    : undefined;
  const scanned = scan(rules, ws, config, options.today, options.now ?? (() => performance.now()), classes);
  cache.save(files);
  const full = options.only === undefined && options.paths === undefined;
  const waived = applyWaivers(config.suppression.waive, scanned, files, rules, full);
  // A path that exists but holds nothing the rules check (a README a hook passes on) is fine; one
  // that does not exist is a typo.
  const unmatched = (paths ?? []).filter(
    (p) => ![...files.keys()].some((path) => under(path, p)) && !existsSync(join(config.root, p)),
  );
  const problems = [
    ...unmatched.map((p) => `"${p}" does not exist`),
    ...(full ? set.failed.map((f) => `${f.file} ${f.reason}`) : []),
    ...scanned.crashes,
    ...waived.unused,
    ...(full ? liveness(rules, scanned.counts, files) : []),
    ...fixtureProblems(rules, set, config, parser),
  ];
  return {
    violations: waived.violations,
    warnings: waived.warnings,
    problems,
    rules,
    files: files.size,
    timings: scanned.timings,
  };
}

/**
 * Every rule's fixtures. A built-in rule's were written for the package's defaults (`[rules]
 * include`, `require_issue`), so they are judged by them: a project that changes its settings
 * changes what the rules see, not what their fixtures may claim.
 */
function fixtureProblems(rules: readonly Rule[], set: RuleSet, config: Config, parser: Parser | undefined): string[] {
  const parsed = parser === undefined ? {} : { parser };
  const fixtures = loadFixtures(set.dirs);
  const builtIn = (id: string) => set.builtin.has(id);
  return [
    ...checkFixtures(
      rules.filter((r) => builtIn(r.id)),
      fixtures.filter((f) => builtIn(f.ruleId)),
      set.known,
      { ...parsed, requireIssue: true, include: DEFAULT_INCLUDE },
    ),
    ...checkFixtures(
      rules.filter((r) => !builtIn(r.id)),
      fixtures.filter((f) => !builtIn(f.ruleId)),
      set.known,
      { ...parsed, requireIssue: config.suppression.require_issue, include: config.rules.include },
    ),
  ];
}

type Waiver = Config["suppression"]["waive"][number];

/**
 * `[[suppression.waive]]` applied: a violation is waived when an entry names its rule and file and
 * its line contains the entry's `match`. An entry whose rule ran over its file and waived nothing
 * is stale, a problem as an unused suppression comment is.
 */
function applyWaivers(
  waivers: readonly Waiver[],
  found: { violations: Violation[]; warnings: Violation[] },
  files: ReadonlyMap<string, FileMeta>,
  rules: readonly Rule[],
  full: boolean,
) {
  const used = new Set<Waiver>();
  // default-ok: a line that is not there holds no text for a waiver to match
  const lineOf = (v: Violation) => files.get(v.file)?.content.split("\n")[v.line - 1] ?? "";
  const keep = (v: Violation) => {
    const waiver = waivers.find(
      (w) => w.rule === v.rule.id && w.file === v.file && (w.match === undefined || lineOf(v).includes(w.match)),
    );
    if (waiver !== undefined) used.add(waiver);
    return waiver === undefined;
  };
  const violations = found.violations.filter(keep);
  const warnings = found.warnings.filter(keep);
  const unused = waivers
    .filter((w) => !used.has(w) && rules.some((r) => r.id === w.rule) && files.has(w.file))
    .map(
      (w) =>
        `[[suppression.waive]] ${w.rule} in ${w.file}${w.match === undefined ? "" : ` ("${w.match}")`} waives nothing: delete it`,
    );
  const unknown = waivers
    .filter((w) => full && !files.has(w.file) && rules.some((r) => r.id === w.rule))
    .map((w) => `[[suppression.waive]] ${w.rule}: ${w.file} is not a file the rules check`);
  return { violations, warnings, unused: [...unused, ...unknown] };
}

/** How many slow files a timing line names. */
const SLOWEST_FILES = 5;

/** Every rule over every file it wants: violations, early warnings, how many files each rule inspected, and timings. */
function scan(
  rules: readonly Rule[],
  ws: Workspace,
  config: Config,
  today: string,
  now: () => number,
  classes?: ClassSpecs,
) {
  const violations: Violation[] = [];
  const warnings: Violation[] = [];
  const crashes: string[] = [];
  const counts = new Map<string, number>();
  const timings: RuleTiming[] = [];
  for (const rule of rules) {
    const result = runRule(rule, ws, rule.files ?? config.rules.include, now, classes);
    (rule.warnUntil !== undefined && today < rule.warnUntil.date ? warnings : violations).push(...result.violations);
    counts.set(rule.id, result.checked);
    timings.push(result.timing);
    const [first, ...rest] = result.failed;
    if (first !== undefined)
      crashes.push(
        `rule "${rule.id}" failed on ${first}${rest.length > 0 ? ` (and ${rest.length} more file(s))` : ""}`,
      );
  }
  return { violations, warnings, counts, crashes, timings };
}

/** One rule over the files its globs and `tests` setting select. */
function runRule(rule: Rule, ws: Workspace, patterns: readonly string[], now: () => number, classes?: ClassSpecs) {
  const started = now();
  const violations: Violation[] = [];
  const failed: string[] = [];
  const slowest: FileTiming[] = [];
  let checked = 0;
  let visited = 0;
  for (const file of ws.files.values()) {
    if (!matchesAny(patterns, file.relativePath) || !wantsTests(rule, file, classes)) continue;
    visited++;
    const at = now();
    const result = evaluate(rule, file, ws);
    slowest.push({ path: file.relativePath, ms: now() - at });
    violations.push(...result.violations);
    if (result.error !== undefined) failed.push(`${file.relativePath}: ${result.error}`);
    if (result.checked) checked++;
  }
  slowest.sort((a, b) => b.ms - a.ms);
  return {
    violations,
    failed,
    checked,
    timing: {
      id: rule.id,
      ms: now() - started,
      visited,
      checked,
      slowest: slowest.slice(0, SLOWEST_FILES),
    },
  };
}

/** Rules that inspected fewer files than their floor, and anchors that found nothing. */
export function liveness(
  rules: readonly Rule[],
  counts: ReadonlyMap<string, number>,
  files: ReadonlyMap<string, FileMeta>,
): string[] {
  return rules.flatMap((rule) => {
    const floor = rule.expected ?? 1;
    const count = counts.get(rule.id) ?? 0;
    const dead =
      count < floor
        ? [
            `rule "${rule.id}" inspected ${count} file(s), fewer than its floor of ${floor}: its scope or marker may have moved. ` +
              "A rule with nothing to inspect yet sets `expected: 0`.",
          ]
        : [];
    const drifted = (rule.anchors ?? []).flatMap((anchor, i) =>
      anchor(files)
        ? []
        : [`rule "${rule.id}" anchor ${i + 1} matched nothing: what it guards has moved or been renamed`],
    );
    return [...dead, ...drifted];
  });
}

/** `path` is `dir` or inside it. */
const under = (path: string, dir: string): boolean => dir === "" || path === dir || path.startsWith(`${dir}/`);

/** Every file some rule wants, read once. Rule fixtures and `[rules] exclude` are left out. */
async function loadProject(
  config: Config,
  set: RuleSet,
  rules: readonly Rule[],
  paths: readonly string[] | undefined,
  listed: readonly string[],
  cache: GraphCache,
): Promise<Map<string, FileMeta>> {
  const wanted = [...new Set([...config.rules.include, ...rules.flatMap((r) => r.files ?? [])])];
  const fixtureDirs = set.dirs.map((d) => `${relative(config.root, join(d, FIXTURE_DIR))}/`);
  const selected = listed.filter(
    (path) =>
      matchesAny(wanted, path) &&
      !matchesAny(config.rules.exclude, path) &&
      !fixtureDirs.some((dir) => path.startsWith(dir)) &&
      (paths === undefined || paths.some((p) => under(path, p))),
  );
  const contents = await Promise.all(selected.map((path) => Bun.file(join(config.root, path)).text()));
  return new Map(selected.map((path, i) => [path, cache.file(path, contents[i] ?? "")]));
}
