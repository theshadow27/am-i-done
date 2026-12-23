import { copyFileSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { bunfigTest, bunfigWithoutCoverage } from "./bunfig-test.js";
import { type Config, loadConfig } from "./config.js";
import { discoverSpecs, isSpecName, runsWhenNamed } from "./discover-specs.js";
import { chooseParser, parse, type Parser, type TSESTree, walk } from "./engine/ast.js";
import { gitIn, gitlessEnv } from "./fingerprint.js";
import { type FileReport, parseJunit, type ReportedCase } from "./junit.js";
import { ownDirectory, run, scratchTree } from "./scratch-tree.js";
import { byClass, type ClassConfig, type TestClass, type TestsConfig } from "./test-classes.js";
import { tmpFile, type TmpScope, tmpScope } from "./tmp.js";
import type { StageOptions, StageResult } from "./types.js";

/**
 * A test a change adds should fail without the change: one that passes on the base ref tests
 * something that was already true.
 *
 * Added means the case is listed here and not on the base, both as Bun's own reporter names them, so
 * no source is parsed. The base is the merge-base with the configured ref, checked out in a scratch
 * worktree with the dependencies of its own lockfile. The changed specs are copied into it and run.
 */

/** A `-t` pattern that matches no name: every case is then listed as skipped, and none runs. */
const LIST_ONLY = "(?!)";
/** Cases named in the warnings of a passing run; the output has them all. */
const NAMED = 10;

type FailFirstConfig = Config["stages"]["fail-first"];
type FailFirstOptions = Pick<StageOptions, "root" | "env" | "signal" | "testClasses">;

/** A spec that differs from the base, and its path there unless it is new. */
export interface ChangedSpec {
  path: string;
  before?: string;
}

/**
 * What became of an added case on the base. `unresolved`: it, or its file, could not be loaded
 * there, so its assertions were never tried. `not-run`: skipped, or behind a hook that threw.
 * `missing`: its file loaded there, and the report does not have it. `unknown`: it cannot be judged.
 */
export type Outcome = "failed" | "passed" | "unresolved" | "not-run" | "missing" | "unknown";

export interface Verdict {
  file: string;
  line: number;
  name: string;
  outcome: Outcome;
  why?: string;
}

/** Nothing in the file could be tried. A loaded file can carry an error too, thrown between its cases. */
const unloaded = (report: FileReport): string | undefined => (report.cases.length === 0 ? report.loadError : undefined);

const verdictOf = (file: string, c: ReportedCase, outcome: Outcome, why?: string): Verdict => ({
  file,
  line: c.line,
  name: c.path.join(" > "),
  outcome,
  ...(why === undefined ? {} : { why }),
});

const keyOf = (path: readonly string[]): string => JSON.stringify(path);

function byKey(report: FileReport): Map<string, ReportedCase[]> {
  const cases = new Map<string, ReportedCase[]>();
  for (const c of report.cases) cases.set(keyOf(c.path), [...(cases.get(keyOf(c.path)) ?? []), c]);
  return cases;
}

/** The change's specs: tracked files that differ from `commit`, and untracked ones. */
export function changedSpecs(root: string, commit: string): ChangedSpec[] {
  const git = gitIn(root);
  const list = (args: string[]) => {
    const out = git.run(args);
    if (out === undefined) throw new Error(`git ${args[0]} failed in ${root}`);
    return out.split("\0").filter(Boolean);
  };
  const fields = list(["diff", "--name-status", "-z", "-M", "--relative", "--diff-filter=AMRT", commit]);
  const changed: ChangedSpec[] = [];
  while (fields.length > 0) {
    const status = fields.shift() as string;
    const from = fields.shift() as string;
    const path = status.startsWith("R") ? (fields.shift() as string) : from;
    // Renamed and otherwise the same: it adds nothing.
    if (status === "R100" && isSpecName(from)) continue;
    changed.push(status === "A" || !isSpecName(from) ? { path } : { path, before: from });
  }
  const untracked = list(["ls-files", "-z", "--others", "--exclude-standard"]).map((path) => ({ path }));
  return [...changed, ...untracked].filter((s) => isSpecName(s.path)).sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The cases of `here` that `before` does not have. `before` is `undefined` for a new file, and has a
 * `loadError` when the base's own version of the file listed nothing.
 */
export function addedCases(file: string, here: FileReport, before: FileReport | undefined) {
  const old = byKey(before ?? { cases: [] });
  const added: ReportedCase[] = [];
  const unknown: Verdict[] = [];
  const broken = before === undefined ? undefined : unloaded(before);
  const doubt = (c: ReportedCase, why: string) => unknown.push(verdictOf(file, c, "unknown", why));
  for (const [key, cases] of byKey(here)) {
    const existing = old.get(key)?.length ?? 0;
    if (broken !== undefined)
      for (const c of cases) doubt(c, `the base's own version of the file lists no tests: ${broken}`);
    else if (existing === 0) added.push(...cases);
    else for (const c of cases.slice(existing)) doubt(c, "it shares its name with a test the base has");
  }
  return { added, unknown };
}

const NOT_THROWN = "test marked with .failing() did not throw";
/** What Bun says when a test has no snapshot to compare with, and it may not write one. */
const NO_SNAPSHOT = /snapshot creation is disabled in CI|Inline snapshot matchers must be called from the test file/i;

/**
 * The lines where Bun puts the cases of an `it.failing`: those of each call's first argument. The
 * report does not say which cases they are, and one that throws is a plain pass in it.
 */
export async function failingLines(file: string, code: string, parser: () => Promise<Parser>): Promise<Set<number>> {
  const lines = new Set<number>();
  if (!code.includes("failing")) return lines;
  const tests = new Set(["it", "test"]);
  const aliases = new Set<string>();
  const isTest = (node: TSESTree.Node): boolean => {
    if (node.type === "Identifier") return tests.has(node.name);
    if (node.type === "CallExpression") return isTest(node.callee);
    if (node.type === "TSAsExpression" || node.type === "TSNonNullExpression") return isTest(node.expression);
    // `bun.it`, of a namespace import, and `it.only`.
    return node.type === "MemberExpression" && (isTest(node.property) || isTest(node.object));
  };
  const isFailing = (node: TSESTree.Node): boolean => {
    if (node.type === "CallExpression") return isFailing(node.callee);
    if (node.type === "TaggedTemplateExpression") return isFailing(node.tag);
    if (node.type === "Identifier") return aliases.has(node.name);
    if (node.type !== "MemberExpression") return false;
    const named = node.property.type === "Identifier" && node.property.name === "failing";
    return (named && isTest(node.object)) || isFailing(node.object);
  };
  walk((await parse(file, code, await parser())).program, (node) => {
    if (node.type === "ImportSpecifier" && isTest(node.imported)) tests.add(node.local.name);
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init) {
      if (isFailing(node.init)) aliases.add(node.id.name);
      else if (isTest(node.init)) tests.add(node.id.name);
    }
    const first = node.type === "CallExpression" && isFailing(node.callee) ? node.arguments[0] : undefined;
    if (first !== undefined) lines.add(first.loc.start.line);
  });
  return lines;
}

/** What each added case did on the base, given what the base reported for its file. */
export function judge(file: string, added: ReportedCase[], there: FileReport): Verdict[] {
  const results = byKey(there);
  const broken = unloaded(there);
  return added.map((c) => {
    if (broken !== undefined) return verdictOf(file, c, "unresolved", broken);
    const result = results.get(keyOf(c.path))?.shift();
    if (result === undefined) {
      const hooked = there.brokenHooks?.some((hook) => hook.every((name, i) => name === c.path[i])) ?? false;
      return hooked ? verdictOf(file, c, "not-run", "behind a hook that threw") : verdictOf(file, c, "missing");
    }
    if (result.status === "skipped") return verdictOf(file, c, "not-run", "skipped");
    if (result.message === NOT_THROWN) return verdictOf(file, c, "unknown", "it.failing");
    if (NO_SNAPSHOT.test(result.message ?? "")) return verdictOf(file, c, "unknown", "it has no snapshot there");
    return verdictOf(file, c, result.status, result.message);
  });
}

/** The report with each case once, where `[test] rerunEach` has Bun run and report every file `times` times. */
export function once(report: FileReport, times: unknown): FileReport {
  if (typeof times !== "number" || times < 2) return report;
  const cases = [...byKey(report).values()].flatMap((same) => same.slice(0, Math.ceil(same.length / times)));
  return { ...report, cases: cases.sort((a, b) => a.line - b.line) };
}

/**
 * `bun test` over `files` in `cwd`, whatever its bunfig.toml says of them (`./` names a file, and the
 * flag replaces the patterns): the files its reporter names, and what it printed.
 */
async function bunTest(
  cwd: string,
  files: readonly string[],
  args: readonly string[],
  options: FailFirstOptions,
): Promise<{ reports: Map<string, FileReport>; output: string }> {
  using report = tmpFile("junit.xml");
  const argv = [process.execPath, "test", ...args, "--reporter=junit", `--reporter-outfile=${report.path}`];
  // bunfig.toml can ask for flat suites, on one side only. Bun 1.4 has nested ones alone, and ignores the flag.
  argv.push("--reporter-junit-suites=nested");
  // Where bunfig.toml turns coverage on, this run's report would replace the test stage's.
  const config = bunfigWithoutCoverage(cwd);
  if (config !== undefined) {
    writeFileSync(report.dir.join("bunfig.toml"), config);
    argv.push(`--config=${report.dir.join("bunfig.toml")}`);
  }
  argv.push("--path-ignore-patterns=", ...files.map((f) => `./${f}`));
  const { output } = await run(argv, cwd, gitlessEnv(options.env), options.signal);
  // Bun's messages name the file in full, and nobody can open one in a tree that is about to go.
  // The real path first: it may end with the other (macOS keeps /var in /private/var).
  const relative = (text: string) => text.replaceAll(`${realpathSync(cwd)}/`, "").replaceAll(`${cwd}/`, "");
  const xml = existsSync(report.path) ? readFileSync(report.path, "utf8") : "";
  const times = bunfigTest(cwd).rerunEach;
  const reports = new Map([...parseJunit(relative(xml))].map(([file, r]) => [file, once(r, times)]));
  return { reports, output: Bun.stripANSI(relative(output)) };
}

/** `bun test` over one file: `undefined` when Bun does not run it, a `loadError` when it ran and Bun has no report. */
async function bunTestFile(
  cwd: string,
  file: string,
  args: readonly string[],
  options: FailFirstOptions,
): Promise<FileReport | undefined> {
  const { reports, output } = await bunTest(cwd, [file], args, options);
  const report = reports.get(file);
  if (report !== undefined) return report;
  // Bun reports a link to a spec under the name of the file it leads to.
  if (reports.size > 0 || /did not match any test files/.test(output)) return undefined;
  // Bun 1.4 leaves out both a file with no tests and one that did not load. Its summary tells them
  // apart, and a file that ended the process has no summary.
  if (/^Ran 0 tests across/m.test(output) && !/^ [1-9]\d* errors?$/m.test(output)) return { cases: [] };
  return { cases: [], loadError: /^\w*error: .*$/im.exec(output)?.[0] ?? "bun test ended without a report" };
}

/**
 * The cases of each file Bun runs, with none of them run. One process lists them all; a file it says
 * nothing about is listed again on its own, so one that ends the process takes no other file's cases
 * with it.
 */
async function listCases(
  cwd: string,
  files: readonly string[],
  options: FailFirstOptions,
): Promise<Map<string, FileReport>> {
  const args = ["-t", LIST_ONLY];
  const listed = new Map<string, FileReport>();
  if (files.length === 0) return listed;
  const { reports } = await bunTest(cwd, files, args, options);
  for (const file of files) {
    const report = reports.get(file) ?? (await bunTestFile(cwd, file, args, options));
    if (report !== undefined) listed.set(file, report);
  }
  return listed;
}

/** Bun writes its report where bunfig.toml says, whatever the command line says. */
function refuseOwnReport(root: string, where: string): void {
  if (bunfigTest(root).reporter?.junit === undefined) return;
  throw new Error(
    `bunfig.toml${where} sets [test.reporter] junit, which overrides the report this stage reads: pass --reporter=junit --reporter-outfile=<path> to bun test instead`,
  );
}

/** Install what the base's lockfile says. This tree's node_modules may hold other versions, and links to its own workspaces. */
async function install(tree: string, project: string, options: FailFirstOptions): Promise<void> {
  const above: string[] = [];
  for (let dir = project; dir.startsWith(tree); dir = dirname(dir)) above.push(dir);
  const has = (...names: string[]) => above.some((dir) => names.some((name) => existsSync(join(dir, name))));
  if (!has("package.json")) return;
  const frozen = has("bun.lock", "bun.lockb") ? ["--frozen-lockfile"] : [];
  // No scripts: the tree shares its git config and hooks with the developer's checkout, and a
  // `prepare` that installs hooks would rewrite those. Not --silent: that says nothing when a
  // lockfile is stale.
  const argv = [process.execPath, "install", "--no-summary", "--ignore-scripts", ...frozen];
  const r = await run(argv, project, gitlessEnv(options.env), options.signal);
  if (!r.ok) throw new Error(`the base's dependencies could not be installed:\n${r.output}`);
}

/**
 * Give the base tree the change's specs, each with the snapshot file Bun keeps for it, or without one
 * where the change has none: an added test would be compared with what the base's file says.
 */
function copySpecs(root: string, tree: string, project: string, specs: readonly ChangedSpec[]): void {
  for (const { path } of specs) {
    for (const file of [path, join(dirname(path), "__snapshots__", `${basename(path)}.snap`)]) {
      const from = join(root, file);
      const to = join(project, file);
      if (!existsSync(from) && !existsSync(to)) continue;
      ownDirectory(tree, dirname(to));
      // A copy onto a symlink writes to what it points at.
      rmSync(to, { recursive: true, force: true });
      if (existsSync(from)) copyFileSync(from, to);
    }
  }
}

/** The commit this change starts from. */
export function mergeBase(root: string, base: string): string {
  const git = gitIn(root);
  const fix = "a shallow clone lacks it: in CI, set fetch-depth: 0 on actions/checkout";
  const commit = git.run(["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  if (commit === undefined && git.run(["rev-parse", "--git-dir"]) === undefined)
    throw new Error(`${root} is not in a git repository, so there is no base to compare with`);
  if (commit === undefined)
    throw new Error(
      `the base "${base}" is not a commit here. Fetch it (${fix}), or set [stages.fail-first] base in done.toml`,
    );
  const found = git.run(["merge-base", commit, "HEAD"]);
  if (found === undefined) throw new Error(`HEAD and "${base}" share no commit here. Fetch the history (${fix})`);
  return found;
}

const LABELS: ReadonlyArray<[Outcome, string]> = [
  ["passed", "passed there: passes without the change"],
  ["failed", "failed there, as it should"],
  ["unresolved", "did not load there (an unresolved import or an error in the file), so its assertions were not tried"],
  ["not-run", "not run there"],
  ["missing", "not found there: the file loaded, and reported no such test"],
  ["unknown", "not judged"],
];

const ADVICE: Partial<Record<Outcome, string>> = {
  passed:
    "It tests something that was already true: assert what this change does. A test that pins existing behaviour on purpose belongs in a change of its own, before this one.",
  missing: "Give it a name that is the same in every checkout, and register it whatever the tree holds.",
};

const describeCase = (v: Verdict): string => {
  const why = v.outcome === "passed" || v.outcome === "failed" ? undefined : v.why?.split("\n")[0];
  return `${v.file}:${v.line} ${v.name.replaceAll("\n", " ")}${why === undefined ? "" : ` (${why})`}`;
};

/** The stage's result: every case in the output, and what is not simply good in the warnings. */
export function resultOf(
  verdicts: readonly Verdict[],
  notes: readonly string[],
  since: string,
  mode: FailFirstConfig["mode"],
): StageResult {
  const groups = LABELS.map(([outcome, label]) => ({
    outcome,
    label,
    cases: verdicts.filter((v) => v.outcome === outcome),
  }));
  const listed = groups.filter((g) => g.cases.length > 0);
  const passed = verdicts.filter((v) => v.outcome === "passed");
  const output = [
    `${verdicts.length} test(s) added since ${since}`,
    ...listed.flatMap((g) => [`${g.cases.length} ${g.label}`, ...g.cases.map((v) => `  ${describeCase(v)}`)]),
    ...notes,
  ].join("\n");
  const bad = listed.filter((g) => ADVICE[g.outcome] !== undefined);
  if (bad.length > 0 && mode === "fail") {
    const error = bad.map((g) => `${g.cases.length} added test(s) ${g.label}\n  → ${ADVICE[g.outcome]}`).join("\n");
    return { success: false, output, error };
  }
  const clean = verdicts.every((v) => v.outcome === "failed");
  const counts = listed.map((g) => `${g.cases.length} ${g.label.split(/[,:]| \(/)[0]}`).join("; ");
  const warnings = [
    ...(clean ? [] : [`of ${verdicts.length} test(s) added since ${since}: ${counts}`]),
    ...passed.slice(0, NAMED).map((v) => `passes without the change: ${describeCase(v)}`),
    ...(passed.length > NAMED ? [`and ${passed.length - NAMED} more that pass without the change (--verbose)`] : []),
    ...notes,
  ];
  return { success: true, output, warnings };
}

async function check(options: FailFirstOptions, { base, mode }: FailFirstConfig): Promise<StageResult> {
  const { root } = options;
  const commit = mergeBase(root, base);
  const since = `${base} (${commit.slice(0, 9)})`;
  const every = changedSpecs(root, commit);
  if (every.length === 0) return { success: true, output: `no specs added or changed since ${since}` };
  const all = discoverSpecs(root);
  const { tests } = await loadConfig(root);
  const classes = [...byClass(all, tests)];
  const { changed, left } = inThisRun(every, classes, options.testClasses);
  if (changed.length === 0) {
    const ran = `(${options.testClasses?.join(", ") || "none"})`;
    const output = [`no specs added or changed since ${since} in the test classes this run includes ${ran}`, ...left];
    return { success: true, output: output.join("\n"), warnings: left };
  }
  refuseOwnReport(root, "");
  const ours = changed.map((s) => s.path).filter((path) => all.includes(path) && runsWhenNamed(path));
  const here = await listCases(root, ours, options);
  const failed = [...here].flatMap(([path, report]) => {
    const why = unloaded(report);
    return why === undefined ? [] : [`  ${path}: ${why}`];
  });
  if (failed.length > 0) throw new Error(`bun test could not list the tests in\n${failed.join("\n")}`);
  // default-ok: a spec with no report has no tests to judge, and `unchecked` below names it
  const specs = changed.filter((s) => (here.get(s.path)?.cases.length ?? 0) > 0);
  const unchecked = changed.flatMap(({ path }) => {
    if (all.includes(path) && !runsWhenNamed(path))
      return [`${path} changed, but Bun runs nothing when given a path with its extension in capitals: rename it`];
    if (!here.has(path)) return [`${path} changed, but bun test does not run it here, so it was not checked`];
    return specs.some((s) => s.path === path) ? [] : [`${path} changed, but lists no tests here, so none were checked`];
  });
  const notes = [...unchecked, ...left];
  // Nothing to look for on the base, so no reason to build it.
  if (specs.length === 0) return resultOf([], notes, since, mode);
  const { verdicts } = await runOnBase(options, commit, specs, here, classArgs(classes, tests));
  return resultOf(verdicts, notes, since, mode);
}

type Classes = ReadonlyArray<[TestClass, readonly string[]]>;

/**
 * The changed specs this run can judge, and a line for each it leaves alone because its class is not
 * in the run (`included`; absent: every one is). Where a class is left out, what its specs need may
 * be missing too, and a test that fails on the base for want of a server would count as a good one.
 */
function inThisRun(specs: ChangedSpec[], classes: Classes, included: FailFirstOptions["testClasses"]) {
  const out = classes.filter(([id]) => included?.includes(id) === false);
  const classOf = ({ path }: ChangedSpec) => out.find(([, paths]) => paths.includes(path))?.[0];
  return {
    changed: specs.filter((s) => classOf(s) === undefined),
    left: specs.flatMap((s) => {
      const id = classOf(s);
      return id === undefined
        ? []
        : [`${s.path} changed, but this run leaves out its class (${id}), so it was not checked`];
    }),
  };
}

type ArgsOf = (path: string) => string[];

/**
 * Each spec's own `bun test` arguments: the time its class gives a test. With Bun's 5 seconds, a slow
 * integration test would time out on the base and count as failing there, whatever it asserts.
 */
function classArgs(classes: Classes, tests: TestsConfig): ArgsOf {
  return (path) =>
    classes
      .filter(([, specs]) => specs.includes(path))
      .map(([id]) => `--timeout=${(tests[id] as ClassConfig).test_timeout_ms}`);
}

/**
 * What `report` says once Bun may write no snapshot.
 *
 * Outside CI, Bun writes a snapshot that is missing, wherever the test wants it, and passes the test.
 * That pass says nothing. So before a test is accused of passing, its spec runs again as in CI, where
 * Bun refuses, and what it refused is taken from that run. Not CI from the start: a test may behave
 * otherwise there.
 */
async function withoutNewSnapshots(
  report: FileReport,
  project: string,
  path: string,
  args: readonly string[],
  options: FailFirstOptions,
): Promise<FileReport> {
  const env = { ...options.env, CI: "true" };
  const refusing = byKey((await bunTestFile(project, path, args, { ...options, env })) ?? { cases: [] });
  const cases = report.cases.map((c) => {
    const again = refusing.get(keyOf(c.path))?.shift();
    return again !== undefined && NO_SNAPSHOT.test(again.message ?? "") ? again : c;
  });
  return { ...report, cases };
}

/** The commit's own project, checked out with its dependencies, for as long as `scope` lasts. */
async function baseProject(
  scope: TmpScope,
  commit: string,
  prefix: string,
  options: FailFirstOptions,
): Promise<{ tree: string; project: string }> {
  const { root, signal } = options;
  const tree = await scratchTree(scope, root, commit, signal);
  const project = join(tree, prefix);
  ownDirectory(tree, project);
  refuseOwnReport(project, " on the base");
  await install(tree, project, options);
  return { tree, project };
}

/** Judge every case the change adds, in trees of `commit` that are gone when this returns. */
async function runOnBase(
  options: FailFirstOptions,
  commit: string,
  specs: readonly ChangedSpec[],
  here: ReadonlyMap<string, FileReport>,
  argsOf: ArgsOf,
): Promise<{ verdicts: Verdict[] }> {
  const { root } = options;
  await using scope = tmpScope();
  // Asked once, before any of the base's code has run: that code shares the repository's config.
  const prefix = gitIn(root).run(["rev-parse", "--show-prefix"]) ?? "";
  const { tree, project } = await baseProject(scope, commit, prefix, options);
  const old = specs.flatMap((s) => s.before ?? []);
  const present = old.filter((path) => existsSync(join(project, path)));
  const before = await listCases(project, present, options);
  // A checkout has every file of its commit, but for the links scratchTree() removes and any that lead nowhere.
  const loadError = "it was a symlink to a file outside the repository, or to none";
  for (const path of old) if (!present.includes(path)) before.set(path, { cases: [], loadError });
  copySpecs(root, tree, project, specs);

  const verdicts: Verdict[] = [];
  const accused: Array<{ path: string; judged: ReportedCase[]; there: FileReport }> = [];
  for (const spec of specs) {
    const was = spec.before === undefined ? undefined : before.get(spec.before);
    const { added, unknown } = addedCases(spec.path, here.get(spec.path) as FileReport, was);
    const source = readFileSync(join(root, spec.path), "utf8");
    const parser = async () => chooseParser((await loadConfig(root)).rules.parser, root);
    const lines = added.length === 0 ? new Set() : await failingLines(spec.path, source, parser);
    const failing = added.filter((c) => lines.has(c.line));
    const judged = added.filter((c) => !failing.includes(c));
    verdicts.push(...unknown, ...failing.map((c) => verdictOf(spec.path, c, "unknown", "it.failing")));
    if (judged.length === 0) continue;
    // One file at a time: without the change one may end the whole process, and its report with it.
    const there = (await bunTestFile(project, spec.path, argsOf(spec.path), options)) ?? { cases: [] };
    const found = judge(spec.path, judged, there);
    if (found.some((v) => v.outcome === "passed")) accused.push({ path: spec.path, judged, there });
    else verdicts.push(...found);
  }
  if (accused.length === 0) return { verdicts };
  // Another tree, for the first may hold the very snapshots these runs are to miss.
  const clean = await baseProject(scope, commit, prefix, options);
  copySpecs(root, clean.tree, clean.project, specs);
  for (const { path, judged, there } of accused) {
    verdicts.push(...judge(path, judged, await withoutNewSnapshots(there, clean.project, path, argsOf(path), options)));
  }
  return { verdicts };
}

/**
 * Judge the change at `options.root` against `config.base`. Anything that keeps it from judging is a
 * failure in either mode; an added test that passes on the base, or is not found there, is left to
 * `config.mode`.
 */
export async function runFailFirst(options: FailFirstOptions, config: FailFirstConfig): Promise<StageResult> {
  // The runner ends a stage with a signal, and this one must take its worktree with it.
  const interrupt = new AbortController();
  const stop = interrupt.abort.bind(interrupt);
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  for (const name of signals) process.on(name, stop);
  try {
    return await check({ ...options, signal: AbortSignal.any([options.signal, interrupt.signal]) }, config);
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    for (const name of signals) process.off(name, stop);
  }
}
