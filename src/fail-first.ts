import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { Config } from "./config.js";
import { gitIn, gitlessEnv } from "./fingerprint.js";
import { type FileReport, parseJunit } from "./junit.js";
import { run, scratchTree } from "./scratch-tree.js";
import { SPEC } from "./spec-cache.js";
import { tmpFile, tmpScope } from "./tmp.js";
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
type FailFirstOptions = Pick<StageOptions, "root" | "env" | "signal">;

/** A spec that differs from the base, and its path there unless it is new. */
export interface ChangedSpec {
  path: string;
  before?: string;
}

/**
 * What became of an added case on the base. `unresolved`: it, or its file, could not be loaded
 * there, so its assertions were never tried. `not-run`: skipped, or never reached. `unknown`: whether
 * the change added it cannot be told.
 */
export type Outcome = "failed" | "passed" | "unresolved" | "not-run" | "unknown";

export interface Verdict {
  file: string;
  line: number;
  name: string;
  outcome: Outcome;
  why?: string;
}

/** Nothing in the file could be tried. A loaded file can carry an error too, thrown between its cases. */
const unloaded = (report: FileReport): string | undefined => (report.cases.length === 0 ? report.loadError : undefined);

const keyOf = (path: readonly string[]): string => JSON.stringify(path);

function byKey(report: FileReport): Map<string, FileReport["cases"]> {
  const cases = new Map<string, FileReport["cases"]>();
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
    changed.push(status === "A" || !SPEC.test(from) ? { path } : { path, before: from });
  }
  const untracked = list(["ls-files", "-z", "--others", "--exclude-standard"]).map((path) => ({ path }));
  return [...changed, ...untracked].filter((s) => SPEC.test(s.path)).sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The cases of `here` that `before` does not have. `before` is `undefined` for a new file, and has a
 * `loadError` when the base's own version of the file listed nothing.
 */
export function addedCases(file: string, here: FileReport, before: FileReport | undefined) {
  const old = byKey(before ?? { cases: [] });
  const added: FileReport["cases"] = [];
  const unknown: Verdict[] = [];
  const broken = before === undefined ? undefined : unloaded(before);
  const doubt = (c: FileReport["cases"][number], why: string) =>
    unknown.push({ file, line: c.line, name: c.path.join(" > "), outcome: "unknown", why });
  for (const [key, cases] of byKey(here)) {
    const existing = old.get(key)?.length ?? 0;
    if (broken !== undefined)
      for (const c of cases) doubt(c, `the base's own version of the file lists no tests: ${broken}`);
    else if (existing === 0) added.push(...cases);
    else for (const c of cases.slice(existing)) doubt(c, "it shares its name with a test the base has");
  }
  return { added, unknown };
}

/** What each added case did on the base, given what the base reported for its file. */
export function judge(file: string, added: FileReport["cases"], there: FileReport): Verdict[] {
  const results = byKey(there);
  const broken = unloaded(there);
  return added.map((c) => {
    const verdict = { file, line: c.line, name: c.path.join(" > ") };
    if (broken !== undefined) return { ...verdict, outcome: "unresolved", why: broken };
    const result = results.get(keyOf(c.path))?.shift();
    if (result === undefined) return { ...verdict, outcome: "not-run", why: "not reached there" };
    if (result.status === "skipped") return { ...verdict, outcome: "not-run", why: "skipped" };
    return { ...verdict, outcome: result.status, ...(result.message === undefined ? {} : { why: result.message }) };
  });
}

/** `bun test` over `files` in `cwd`: the files its reporter names, and what it printed. */
async function bunTest(
  cwd: string,
  files: readonly string[],
  args: readonly string[],
  options: FailFirstOptions,
): Promise<{ reports: Map<string, FileReport>; output: string }> {
  using report = tmpFile("junit.xml");
  const argv = [process.execPath, "test", ...args, "--reporter=junit", `--reporter-outfile=${report.path}`];
  // Where bunfig.toml turns coverage on, its report must not replace the test stage's.
  argv.push(`--coverage-dir=${report.dir.join("coverage")}`, ...files.map((f) => `./${f}`));
  const { output } = await run(argv, cwd, gitlessEnv(options.env), options.signal);
  // Bun's messages name the file in full, and nobody can open one in a tree that is about to go.
  // The real path first: it may end with the other (macOS keeps /var in /private/var).
  const relative = (text: string) => text.replaceAll(`${realpathSync(cwd)}/`, "").replaceAll(`${cwd}/`, "");
  const xml = existsSync(report.path) ? readFileSync(report.path, "utf8") : "";
  return { reports: parseJunit(relative(xml)), output: relative(output) };
}

/** `bun test` over one file, which always gets a report: a `loadError` when Bun has none. */
async function bunTestFile(
  cwd: string,
  file: string,
  args: readonly string[],
  options: FailFirstOptions,
): Promise<FileReport> {
  const { reports, output } = await bunTest(cwd, [file], args, options);
  const report = reports.get(file);
  if (report !== undefined) return report;
  // Bun 1.4 leaves out both a file with no tests and one that did not load. Its summary tells them
  // apart, and a file that ended the process has no summary.
  if (/^Ran 0 tests across/m.test(output) && !/^ [1-9]\d* errors?$/m.test(output)) return { cases: [] };
  return { cases: [], loadError: /^\w*error: .*$/im.exec(output)?.[0] ?? "bun test ended without a report" };
}

/**
 * The cases of each file, none of them run. One process lists them all; a file it says nothing about
 * is listed again on its own, so one that ends the process takes no other file's cases with it.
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
  for (const file of files) listed.set(file, reports.get(file) ?? (await bunTestFile(cwd, file, args, options)));
  return listed;
}

/** Bun writes its report where bunfig.toml says, whatever the command line says. */
function refuseOwnReport(root: string, where: string): void {
  const path = join(root, "bunfig.toml");
  if (!existsSync(path)) return;
  const bunfig = Bun.TOML.parse(readFileSync(path, "utf8")) as { test?: { reporter?: { junit?: unknown } } };
  if (bunfig.test?.reporter?.junit === undefined) return;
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

/** Copy the change's specs into the base tree, each with the snapshot file Bun keeps for it. */
function copySpecs(root: string, project: string, specs: readonly ChangedSpec[]): void {
  for (const { path } of specs) {
    for (const file of [path, join(dirname(path), "__snapshots__", `${basename(path)}.snap`)]) {
      if (!existsSync(join(root, file))) continue;
      mkdirSync(dirname(join(project, file)), { recursive: true });
      copyFileSync(join(root, file), join(project, file));
    }
  }
}

/** The commit this change starts from. */
export function mergeBase(root: string, base: string): string {
  const git = gitIn(root);
  if (git.run(["rev-parse", "--git-dir"]) === undefined)
    throw new Error(`${root} is not in a git repository, so there is no base to compare with`);
  const fix = "a shallow clone lacks it: in CI, set fetch-depth: 0 on actions/checkout";
  const commit = git.run(["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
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
  ["unknown", "not judged: whether the change added it cannot be told"],
];

const describeCase = (v: Verdict): string => {
  const why = v.outcome === "passed" || v.outcome === "failed" ? undefined : v.why?.split("\n")[0];
  return `${v.file}:${v.line} ${v.name.replaceAll("\n", " ")}${why === undefined ? "" : ` (${why})`}`;
};

/** The stage's result: every case in the output, and what is not simply good in the warnings. */
export function resultOf(
  verdicts: readonly Verdict[],
  unlisted: readonly string[],
  since: string,
  mode: FailFirstConfig["mode"],
): StageResult {
  const groups = LABELS.map(([outcome, label]) => ({ label, cases: verdicts.filter((v) => v.outcome === outcome) }));
  const listed = groups.filter((g) => g.cases.length > 0);
  const passed = verdicts.filter((v) => v.outcome === "passed");
  const notes = unlisted.map((file) => `${file} changed, but lists no tests here, so none were checked`);
  const output = [
    `${verdicts.length} test(s) added since ${since}`,
    ...listed.flatMap((g) => [`${g.cases.length} ${g.label}`, ...g.cases.map((v) => `  ${describeCase(v)}`)]),
    ...notes,
  ].join("\n");
  if (passed.length > 0 && mode === "fail")
    return { success: false, output, error: `${passed.length} added test(s) pass without the change` };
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
  const specs = changedSpecs(root, commit);
  if (specs.length === 0) return { success: true, output: `no specs added or changed since ${since}` };
  refuseOwnReport(root, "");
  const paths = specs.map((s) => s.path);
  const here = await listCases(root, paths, options);
  const failed = [...here].flatMap(([path, report]) => {
    const why = unloaded(report);
    return why === undefined ? [] : [`  ${path}: ${why}`];
  });
  if (failed.length > 0) throw new Error(`bun test could not list the tests in\n${failed.join("\n")}`);
  const unlisted = paths.filter((path) => here.get(path)?.cases.length === 0);
  const { verdicts } = await runOnBase(options, commit, specs, here);
  return resultOf(verdicts, unlisted, since, mode);
}

/** Judge every case the change adds, in a tree of `commit` that is gone when this returns. */
async function runOnBase(
  options: FailFirstOptions,
  commit: string,
  specs: readonly ChangedSpec[],
  here: ReadonlyMap<string, FileReport>,
): Promise<{ verdicts: Verdict[] }> {
  const { root, signal } = options;
  await using scope = tmpScope();
  const tree = await scratchTree(scope, root, commit, signal);
  const project = join(tree, gitIn(root).run(["rev-parse", "--show-prefix"]) ?? "");
  mkdirSync(project, { recursive: true });
  refuseOwnReport(project, " on the base");
  await install(tree, project, options);
  const existing = specs.flatMap((s) => s.before ?? []);
  const before = await listCases(project, existing, options);
  copySpecs(root, project, specs);

  const verdicts: Verdict[] = [];
  for (const spec of specs) {
    const old = spec.before === undefined ? undefined : before.get(spec.before);
    const { added, unknown } = addedCases(spec.path, here.get(spec.path) as FileReport, old);
    verdicts.push(...unknown);
    if (added.length === 0) continue;
    // One file at a time: without the change one may end the whole process, and its report with it.
    const there = await bunTestFile(project, spec.path, [], options);
    verdicts.push(...judge(spec.path, added, there));
  }
  return { verdicts };
}

/**
 * Judge the change at `options.root` against `config.base`. Anything that keeps it from judging is a
 * failure in either mode; only a test that passes on the base is left to `config.mode`.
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
