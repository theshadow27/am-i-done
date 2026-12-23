import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { parseConfig } from "./config.js";
import { addedCases, changedSpecs, failingLines, resultOf, runFailFirst, type Verdict } from "./fail-first.js";
import { gitIn } from "./fingerprint.js";
import { parseJunit } from "./junit.js";
import { sweepScratchTrees } from "./scratch-tree.js";
import { stageArgv } from "./stage-process.js";
import failFirst from "./stages/builtin/fail-first.stage.js";
import type { TestClass } from "./test-classes.js";
import { sweepDeadTmpRoots, tmpDir, tmpScope } from "./tmp.js";
import type { StageResult } from "./types.js";

type Files = Record<string, string>;

// The tests that start processes run side by side, so on a busy machine each takes as long as all.
setDefaultTimeout(30_000);

const scope = tmpScope();
afterAll(() => scope[Symbol.asyncDispose]());

function write(root: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function git(root: string, ...args: string[]): string {
  const out = gitIn(root).run(args);
  if (out === undefined) throw new Error(`git ${args.join(" ")} failed`);
  return out;
}

/**
 * A repository whose `origin/main` holds `files` and `links`. A git process is slow on a loaded
 * machine, so what is only a file under `.git` is written as one, and a second repository with the
 * same content is a copy of the first.
 */
function repo(files: Files, links: Files = {}): string {
  const key = JSON.stringify([files, links]);
  const made = originals.get(key) ?? original(files, links);
  originals.set(key, made);
  const root = scope.dir("repo-");
  cpSync(made, root, { recursive: true, verbatimSymlinks: true });
  return root;
}

const originals = new Map<string, string>();

function original(files: Files, links: Files): string {
  const root = scope.dir("original-");
  // No maintenance: a commit starts it in the background, and its lock file would come and go under the copy.
  write(root, {
    ...files,
    ".git/HEAD": "ref: refs/heads/work\n",
    ".git/config":
      "[core]\n\trepositoryformatversion = 0\n[user]\n\tname = t\n\temail = t@example.com\n[commit]\n\tgpgsign = false\n[maintenance]\n\tauto = false\n",
  });
  for (const dir of ["objects", "refs", "hooks"]) mkdirSync(join(root, ".git", dir));
  for (const [path, target] of Object.entries(links)) symlinkSync(target, join(root, path));
  commit(root);
  write(root, { ".git/refs/remotes/origin/main": readFileSync(join(root, ".git/refs/heads/work"), "utf8") });
  return root;
}

function commit(root: string): void {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "x");
}

/** package.json and the lockfile of a project whose one dependency is its own `dep` folder. */
const withDep = (manifest: object = {}, lock: object = {}): Files => {
  const project = { name: "p", dependencies: { dep: "file:./dep" } };
  return {
    "package.json": JSON.stringify({ ...project, ...manifest }),
    "bun.lock": JSON.stringify({
      lockfileVersion: 1,
      workspaces: { "": project },
      ...lock,
      packages: { dep: ["dep@file:dep", {}] },
    }),
  };
};

/** What `git worktree list` lists: the repository, and an entry in here for each other tree. */
const worktrees = (root: string) => {
  const entries = join(root, ".git/worktrees");
  return 1 + (existsSync(entries) ? readdirSync(entries).length : 0);
};
const options = (root: string, signal = new AbortController().signal) => ({ root, env: process.env, signal });
const config = (over: Partial<Parameters<typeof runFailFirst>[1]> = {}) => ({
  ...parseConfig("", "/").stages["fail-first"],
  enabled: true,
  ...over,
});

/**
 * `am-i-done` over `root`, in a process of its own: a run that ends takes down every process its
 * own process has started, and these tests run side by side, as nearly all their time is waiting.
 */
async function gate(root: string, env: Record<string, string> = {}): Promise<{ code: number; text: string }> {
  const argv = [process.execPath, join(import.meta.dir, "../bin/am-i-done.ts"), "--ci", "--only", "fail-first"];
  const child = Bun.spawn(argv, {
    cwd: root,
    env: { PATH: process.env["PATH"], ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([child.stdout.text(), child.stderr.text()]);
  return { code: await child.exited, text: out + err };
}

const BUN = 'import { beforeAll, describe, expect, it } from "bun:test";\n';
const SUM_SPEC = `${BUN}import { sum } from "./sum";\ndescribe("sum", () => {\n  it("adds zero", () => expect(sum(1, 0)).toBe(1));\n`;
const SNAPSHOTS = "// Bun Snapshot v1, https://bun.sh/docs/test/snapshots\n\n";
/** What the test stage's coverage run left, in a folder both the change and the base name in full. */
const coverageDir = scope.dir("coverage-");
const measured = join(coverageDir, "lcov.info");
write(coverageDir, { "lcov.info": "as bun test left it" });
/**
 * What would hide a passing test (every file twice, and no nesting in the report), and coverage, whose
 * folder no flag of `bun test` overrides.
 */
const SHAPE = `[test]
rerunEach = 2
pathIgnorePatterns = ['nothing/**']
coverage = true
coverageReporter = ["text", "lcov"]
coverageDir = "${coverageDir}"
preload = ["./preload.ts"]
[test.reporter]
junitSuites = 'flat'
`;
const PRELOAD = 'process.env["PRELOADED"] = "yes";\n';

/** The files below `dir`, and what they hold. */
const contents = (dir: string) =>
  [...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true })]
    .sort()
    .map((path) => [path, readFileSync(join(dir, path), "utf8")]);

// A run starts some 20 processes, and one more spec in it starts one or two. So one run judges every
// change that does not get in another's way, and each test below looks at its own part of the result.
describe("a change with every kind of added test", () => {
  let root = "";
  let project = "";
  let result: StageResult;
  /** The cases listed under each outcome, without the reasons. */
  const under = (heading: string) => {
    const lines = (result.output ?? "").split("\n");
    const rest = lines.slice(lines.findIndex((l) => l.includes(` ${heading}`)) + 1);
    const end = rest.findIndex((l) => !l.startsWith("  "));
    return rest.slice(0, end === -1 ? undefined : end).map((l) => l.trim().replace(/ \(.*/, ""));
  };

  const outside = scope.dir("outside-");
  const theirs = {
    "a.spec.ts": "original",
    "a.spec.ts.snap": "original",
    "keep/b.spec.ts": "original",
    "modules/x": "original",
    "pkg/x": "original",
  };
  /** Symlinks the base has where the change has files and folders. */
  const links = {
    "a.spec.ts": join(outside, "a.spec.ts"),
    __snapshots__: outside,
    linked: join(outside, "keep"),
    loose: join(outside, "pkg"),
    node_modules: join(outside, "modules"),
    "absent.spec.ts": join(outside, "absent.spec.ts"),
    "within.spec.ts": "lib.ts",
    folder: "dep",
  };

  const ran = join(scope.dir("ran-"), "ran");
  const script = (name: string) =>
    `echo ${name} >> ${ran}; git config core.hooksPath elsewhere; echo x > "$(git rev-parse --git-common-dir)/hooks/pre-commit"`;
  const scripts = Object.fromEntries(["preinstall", "postinstall", "prepare"].map((name) => [name, script(name)]));
  const shared = () => [readFileSync(join(root, ".git/config"), "utf8"), readdirSync(join(root, ".git/hooks")).sort()];
  let sharedBefore: unknown;

  beforeAll(async () => {
    write(outside, theirs);
    // The project is a folder of the repository, with a dependency that needs no network.
    const inProject = (files: Files): Files =>
      Object.fromEntries(Object.entries(files).map(([path, text]) => [`pkg/${path}`, text]));
    root = repo(
      {
        ".gitignore": "node_modules/\n.am-i-done/\n*.ignored\n",
        ...inProject({
          "done.toml":
            '[tests.unit]\nfiles = ["src/unit.spec.ts"]\n[tests.integration]\nfiles = ["src/slow.spec.ts"]\ntest_timeout_ms = 20\n[tests.e2e]\nfiles = ["src/server.spec.ts"]\n',
          ...withDep({ scripts, trustedDependencies: ["dep"] }, { trustedDependencies: ["dep"] }),
          "dep/package.json": JSON.stringify({
            name: "dep",
            version: "1.0.0",
            main: "index.ts",
            scripts: { postinstall: script("dep") },
          }),
          "dep/index.ts": "export const zero = 0;\n",
          "lib.ts": "export const one = 1;\n",
          "src/sum.ts":
            'import { zero } from "dep";\nexport const sum = (a: number, b: number) => (b === zero ? a : 0);\n',
          "src/work.ts": "export const work = () => Bun.sleep(60);\n",
          "src/sum.spec.ts": `${SUM_SPEC}});\n`,
          "src/old-name.spec.ts": `${BUN}it("moved with its file", () => {});\n// ${"padding ".repeat(20)}\n`,
          "src/moved.spec.ts": `${BUN}it("moved as it was", () => {});\n`,
          "src/broken.spec.ts": `${BUN}import "./not-written-yet";\nit("was broken", () => {});\n`,
          "src/type.spec.ts": "export type A = 1;\n",
          "src/empty.spec.ts": "export {};\n",
          "src/exits.spec.ts": "process.exit(0);\n",
          "src/file.spec.ts": `${BUN}it("old", () => {});\n`,
          "src/__snapshots__/file.spec.ts.snap": `${SNAPSHOTS}exports[\`lost 1\`] = \`2\`;\n`,
        }),
      },
      Object.fromEntries(Object.entries(links).map(([path, target]) => [`pkg/${path}`, target])),
    );
    project = join(root, "pkg");
    for (const path of [...Object.keys(links), "src/__snapshots__/file.spec.ts.snap", "src/old-name.spec.ts"])
      rmSync(join(project, path));
    renameSync(join(project, "src/moved.spec.ts"), join(project, "src/elsewhere.spec.ts"));
    write(root, { "outside.spec.ts": `${BUN}it("is another project's", () => {});\n` });
    const worksInTime = `${BUN}import { work } from "./work";\nit("works in time", async () => { await work(); });\n`;
    write(project, {
      "bunfig.toml": SHAPE,
      "preload.ts": PRELOAD,
      "src/new-name.spec.ts": `${BUN}it("moved with its file", () => {});\n// ${"padding ".repeat(20)}edited\n`,
      "src/sum.ts": "export const sum = (a: number, b: number) => a + b;\n",
      "src/sum.spec.ts": `${SUM_SPEC}
  it("vacuous", () => expect(sum(2, 0)).toBe(2));
  it("real", () => expect(sum(2, 2)).toBe(4));
  it("adds zero", () => {});
  it.skip("skipped", () => {});
  it.todo("todo");
  it("dynamic", async () => { await import("./fresh"); });
  it("snapshot", () => expect(sum(2, 3)).toMatchSnapshot());
  describe("hooked", () => {
    beforeAll(() => { if (sum(1, 1) !== 2) throw new Error("no"); });
    it("behind a hook", () => {});
  });
  it.failing("known bug", () => expect(sum(2, 2)).toBe(5));
  it.failing(
    "known bug, formatted",
    () => expect(sum(2, 2)).toBe(5),
  );
  const known = it.failing;
  known("no longer a bug", () => {});
});
`,
      "src/__snapshots__/sum.spec.ts.snap": `${SNAPSHOTS}exports[\`sum snapshot 1\`] = \`5\`;\n`,
      "src/broken.spec.ts": `${BUN}it("was broken", () => {});\n`,
      "src/type.spec.ts": "export type A = 2;\n",
      "src/empty.spec.ts": `${BUN}it("first test of its file", () => {});\n`,
      "src/exits.spec.ts": `${BUN}it("no longer exits", () => {});\n`,
      "src/fresh.ts": "export const fresh = 1;\n",
      "src/where.spec.ts": `${BUN}it(process.cwd(), () => {});\n`,

      "src/work.ts": "export const work = () => {};\n",
      "src/unit.spec.ts": worksInTime,
      "src/slow.spec.ts": worksInTime,
      // Loading it is enough to need what is not here.
      "src/server.spec.ts": 'throw new Error("no server");\n',

      "src/snap.spec.ts": `${BUN}it("new", () => expect(1).toMatchSnapshot());
it("new inline", () => expect(1).toMatchInlineSnapshot());
it("kept", () => expect(1).toMatchSnapshot());
it("kept inline", () => expect(1).toMatchInlineSnapshot("1"));
it("sees no CI", () => expect(process.env["CI"]).toBeUndefined());
`,
      "src/__snapshots__/snap.spec.ts.snap": `${SNAPSHOTS}exports[\`kept 1\`] = \`1\`;\n`,
      // Bun can put a snapshot anywhere, and git may be told to ignore it.
      "src/file.spec.ts": `${BUN}it("old", () => {});
it("file", () => expect("x").toMatchFileSnapshot("./deep/kept.ignored"));
it("beside it", () => {});
it("lost", () => expect(1).toMatchSnapshot());
`,

      "a.spec.ts": `${BUN}it("linked", () => expect(1).toMatchSnapshot());\n`,
      "__snapshots__/a.spec.ts.snap": `${SNAPSHOTS}exports[\`linked 1\`] = \`1\`;\n`,
      // It passes, so it runs a second time, in a second tree.
      "linked/b.spec.ts": `${BUN}import { cpSync, existsSync, writeFileSync } from "node:fs";
it("b", () => { if (existsSync("loose")) writeFileSync("loose/x", "written"); });\n`,
      "folder/c.spec.ts": `${BUN}it("c", () => {});\n`,
      "absent.spec.ts": `${BUN}it("absent", () => {});\n`,
      // Passes only if the copy did not go through the link, over lib.ts.
      "within.spec.ts": `${BUN}import { one } from "./lib";\nit("within", () => expect(one).toBe(1));\n`,
    });
    commit(root);
    // Not committed, nor added.
    write(project, {
      "src/fresh.spec.ts": `${BUN}import { fresh } from "./fresh";\nit("uses the new module", () => expect(fresh).toBe(1));\n`,
    });
    sharedBefore = shared();
    const { CI: _, ...env } = process.env;
    result = await runFailFirst({ ...options(project), env, testClasses: ["unit", "integration"] }, config());
  });

  it("finds the specs that changed, following a rename, within the project only", () => {
    const same = (path: string) => ({ path, before: path });
    expect(changedSpecs(project, git(root, "rev-parse", "origin/main"))).toEqual([
      same("a.spec.ts"),
      same("absent.spec.ts"),
      { path: "folder/c.spec.ts" },
      { path: "linked/b.spec.ts" },
      same("src/broken.spec.ts"),
      same("src/empty.spec.ts"),
      same("src/exits.spec.ts"),
      same("src/file.spec.ts"),
      { path: "src/fresh.spec.ts" },
      { path: "src/new-name.spec.ts", before: "src/old-name.spec.ts" },
      { path: "src/server.spec.ts" },
      { path: "src/slow.spec.ts" },
      { path: "src/snap.spec.ts" },
      same("src/sum.spec.ts"),
      same("src/type.spec.ts"),
      { path: "src/unit.spec.ts" },
      { path: "src/where.spec.ts" },
      same("within.spec.ts"),
    ]);
  });

  it("sorts each added test by what it did on the base, and leaves no worktree", () => {
    // Bun 1.4 has no toMatchFileSnapshot, so there that test fails as any other.
    const file = "toMatchFileSnapshot" in expect("x");
    expect(result.output).toStartWith("31 test(s) added since origin/main (");
    expect(under("passed there").sort()).toEqual([
      "folder/c.spec.ts:2 c",
      "linked/b.spec.ts:3 b",
      "src/empty.spec.ts:2 first test of its file",
      "src/file.spec.ts:4 beside it",
      "src/snap.spec.ts:4 kept",
      "src/snap.spec.ts:5 kept inline",
      "src/snap.spec.ts:6 sees no CI",
      "src/sum.spec.ts:6 sum > vacuous",
      "src/unit.spec.ts:3 works in time",
      "within.spec.ts:3 within",
    ]);
    expect(under("failed there").sort()).toEqual([
      ...(file ? [] : ["src/file.spec.ts:3 file"]),
      "src/slow.spec.ts:3 works in time",
      "src/sum.spec.ts:12 sum > snapshot",
      "src/sum.spec.ts:7 sum > real",
    ]);
    expect(under("did not load there")).toEqual([
      "src/fresh.spec.ts:3 uses the new module",
      "src/sum.spec.ts:11 sum > dynamic",
    ]);
    expect(under("not run there")).toEqual([
      "src/sum.spec.ts:9 sum > skipped",
      "src/sum.spec.ts:10 sum > todo",
      "src/sum.spec.ts:15 sum > hooked > behind a hook",
    ]);
    // Its name differs from one checkout to the next.
    expect(under("not found there")).toEqual([`src/where.spec.ts:2 ${project}`]);
    expect(under("not judged").sort()).toEqual([
      "a.spec.ts:2 linked",
      "absent.spec.ts:2 absent",
      "src/broken.spec.ts:2 was broken",
      "src/exits.spec.ts:2 no longer exits",
      ...(file ? ["src/file.spec.ts:3 file"] : []),
      "src/file.spec.ts:5 lost",
      "src/snap.spec.ts:2 new",
      "src/snap.spec.ts:3 new inline",
      "src/sum.spec.ts:17 sum > known bug",
      "src/sum.spec.ts:19 sum > known bug, formatted",
      "src/sum.spec.ts:23 sum > no longer a bug",
      "src/sum.spec.ts:8 sum > adds zero",
    ]);
    expect(result.output).toMatch(/fresh\.spec\.ts:3 .*Cannot find module/);
    expect(result.success).toBe(true);
    expect(result.warnings).toContain("passes without the change: src/sum.spec.ts:6 sum > vacuous");
    expect(result.warnings?.at(-2)).toContain("src/type.spec.ts changed, but lists no tests here");
    expect(worktrees(root)).toBe(1);
  });

  it("leaves the coverage report of the tests alone", () => {
    expect(readFileSync(measured, "utf8")).toBe("as bun test left it");
    expect(readdirSync(coverageDir)).toEqual(["lcov.info"]);
  });

  it("gives a test the time its class does, and leaves alone a class that is not in the run", () => {
    // The same test, and the base takes longer over it than the integration class allows.
    expect(under("passed there")).toContain("src/unit.spec.ts:3 works in time");
    expect(under("failed there")).toContain("src/slow.spec.ts:3 works in time");
    const left = "src/server.spec.ts changed, but this run leaves out its class (e2e), so it was not checked";
    expect(result.output).toEndWith(left);
    expect(result.warnings?.at(-1)).toBe(left);
  });

  it("does not judge a snapshot test that has no snapshot in the change, wherever Bun would write it", () => {
    const why = "(it has no snapshot there)";
    expect(result.output).toContain(`  src/snap.spec.ts:2 new ${why}\n  src/snap.spec.ts:3 new inline ${why}\n`);
    // The base has a snapshot file for this one, which the change deletes.
    expect(result.output).toContain(`  src/file.spec.ts:5 lost ${why}`);
    if ("toMatchFileSnapshot" in expect("x")) expect(result.output).toContain(`  src/file.spec.ts:3 file ${why}`);
  });

  it("runs no script of the base or of a dependency it trusts, so the repository's config and hooks stay as they are", () => {
    expect(existsSync(ran) ? readFileSync(ran, "utf8") : "").toBe("");
    expect(shared()).toEqual(sharedBefore as ReturnType<typeof shared>);
  });

  it("writes nothing outside the scratch tree through the base's symlinks", () => {
    expect(contents(outside)).toEqual(Object.entries(theirs).sort());
    // What these two held on the base was outside the repository, so what they add is not known.
    const why = "the base's own version of the file lists no tests: it was a symlink to a file outside the repository";
    expect(result.output).toContain(`  a.spec.ts:2 linked (${why}, or to none)`);
    expect(result.output).toContain(`  absent.spec.ts:2 absent (${why}, or to none)`);
  });
});

describe.concurrent("the stage, as the gate runs it", () => {
  /** Run it over an uncommitted `spec`, with the temp root inside the project. The developer's work must survive. */
  async function overWork(doneToml: string, spec: string, over: Record<string, string>, tmp = ".tmp") {
    const root = repo(
      {
        ".gitignore": ".tmp*\n.am-i-done/\n",
        "work.txt": "committed\n",
        "real/one.ts": "export const one = 1;\n",
        // The base's alone: the change removes it.
        "bunfig.toml": SHAPE.replace("nothing/", ""),
        "preload.ts": PRELOAD,
        // And no lockfile, so nothing for the install to hold to.
        "package.json": '{ "name": "p", "dependencies": { "real": "file:./real" } }',
        "real/package.json": '{ "name": "real", "version": "1.0.0" }',
      },
      { folder: "real", "file.ts": "real/one.ts" },
    );
    write(root, {
      "done.toml": doneToml,
      ".tmp/keep": "",
      "work.txt": "not committed\n",
      "notes.txt": "not added\n",
      "a.spec.ts": spec,
      "__snapshots__/a.spec.ts.snap": `${SNAPSHOTS}exports[\`kept 1\`] = \`1\`;\n`,
    });
    symlinkSync(".tmp", join(root, ".tmp-link"));
    rmSync(join(root, "bunfig.toml"));
    const state = () => [
      ...["work.txt", "notes.txt", "a.spec.ts", ".git/HEAD"].map((path) => readFileSync(join(root, path), "utf8")),
      git(root, "status", "--porcelain"),
      worktrees(root),
    ];
    const before = state();
    const ended = await gate(root, { TMPDIR: join(root, tmp), VICTIM: root, ...over });
    expect(state()).toEqual(before);
    return ended;
  }

  it("leaves the developer's work alone when a base test removes .git, and a hook's repository when nothing is stripped from the environment", async () => {
    const decoy = repo({ "a.txt": "a" });
    const before = readdirSync(join(decoy, ".git")).sort();
    const index = readFileSync(join(decoy, ".git/index"));
    const { code, text } = await overWork(
      "[stages.fail-first]\nenabled = true\n[run]\nstrip_env = []\n",
      // It passes, so it is about to be accused, and that takes a clean tree. And only if .git was
      // there, and the base's own links, which stay inside the repository, still are.
      `${BUN}import { rmSync } from "node:fs";
import { one } from "./folder/one";
import { one as same } from "./file";
it("a", () => { rmSync(".git"); expect(one).toBe(same); });\n`,
      { GIT_DIR: join(decoy, ".git"), GIT_INDEX_FILE: join(decoy, ".git/index") },
      ".tmp-link",
    );
    expect(text).toContain("passes without the change: a.spec.ts:5 a");
    expect(code).toBe(0);
    expect(readdirSync(join(decoy, ".git")).sort()).toEqual(before);
    expect(readFileSync(join(decoy, ".git/index"))).toEqual(index);
    expect(worktrees(decoy)).toBe(1);
  });

  it("leaves the developer's work alone when a base test points .git at it, and in mode fail fails for that test alone, in CI and whatever the base's bunfig.toml says", async () => {
    const { code, text } = await overWork(
      '[stages.fail-first]\nenabled = true\nmode = "fail"\n[run]\nrerun = "off"\n',
      `${BUN}import { writeFileSync } from "node:fs";
describe("d", () => { it("a", () => { writeFileSync(".git", \`gitdir: \${process.env["VICTIM"]}/.git\`); }); });
it("fails", () => expect(1).toBe(2));
it("new", () => expect(1).toMatchSnapshot());
it("sees no CI", () => expect(process.env["CI"]).toBeUndefined());
it("sees the preload", () => expect(process.env["PRELOADED"]).toBe("yes"));
it("new inline", () => expect(1).toMatchInlineSnapshot());
it("kept", () => expect(1).toMatchSnapshot());
it("kept inline", () => expect(1).toMatchInlineSnapshot("1"));
it("file", () => expect("x").toMatchFileSnapshot("./deep/kept.txt"));
it("beside it", () => {});\n`,
      { CI: "true" },
    );
    // Bun 1.4 has no toMatchFileSnapshot, so there that test fails as any other.
    const file = "toMatchFileSnapshot" in expect("x");
    const why = "(it has no snapshot there)";
    const lines = [
      "5 passed there: passes without the change",
      "  a.spec.ts:3 d > a",
      "  a.spec.ts:7 sees the preload",
      "  a.spec.ts:9 kept",
      "  a.spec.ts:10 kept inline",
      "  a.spec.ts:12 beside it",
      `${file ? 2 : 3} failed there, as it should`,
      "  a.spec.ts:4 fails",
      "  a.spec.ts:6 sees no CI",
      ...(file ? [] : ["  a.spec.ts:11 file"]),
      `${file ? 3 : 2} not judged`,
      `  a.spec.ts:5 new ${why}`,
      `  a.spec.ts:8 new inline ${why}`,
      ...(file ? [`  a.spec.ts:11 file ${why}`] : []),
    ];
    expect(text).toContain(`${lines.join("\n")}\n`);
    expect(text).toMatch(/5 added test\(s\) passed there: passes without the change\n\s*→ .*assert what/);
    expect(code).toBe(1);
    // The base's own bunfig.toml turned coverage on.
    expect(readFileSync(measured, "utf8")).toBe("as bun test left it");
  });

  /** The stage on a change whose test never finishes on the base, as the runner starts it. */
  it("takes its worktree with it when ended, and leaves an entry only when killed outright, which the next run removes", async () => {
    const root = repo({ "a.txt": "a" });
    const started = scope.dir("started-");
    const spec = `${BUN}import { writeFileSync } from "node:fs";
it("hangs", async () => { writeFileSync(\`${started}/\${process.pid}\`, ""); await Bun.sleep(60_000); }, 60_000);\n`;
    write(root, { "a.spec.ts": spec, "done.toml": "[stages.fail-first]\nenabled = true\n" });
    const start = () => {
      const result = join(scope.dir("result-"), "result.json");
      const module = join(import.meta.dir, "stages/builtin/fail-first.stage.ts");
      const run = {
        module,
        id: "fail-first",
        args: [],
        root,
        context: "ci",
        mode: "ci",
        verbose: false,
        result,
      } satisfies Parameters<typeof stageArgv>[0];
      return { child: Bun.spawn(stageArgv(run), { stdout: "ignore", stderr: "ignore" }), result };
    };
    const [ended, killed] = [start(), start()];
    try {
      const running = () => ended.child.exitCode === null && killed.child.exitCode === null;
      while (readdirSync(started).length < 2 && running()) await Bun.sleep(10);
      expect(worktrees(root)).toBe(3);

      ended.child.kill("SIGTERM");
      await ended.child.exited;
      expect(worktrees(root)).toBe(2);
      expect(JSON.parse(readFileSync(ended.result, "utf8"))).toEqual({ success: false, error: "interrupted" });

      expect(sweepScratchTrees(root)).toEqual([]);
      killed.child.kill("SIGKILL");
      await killed.child.exited;
      expect(worktrees(root)).toBe(2);
      sweepDeadTmpRoots();
      expect(sweepScratchTrees(root)).toHaveLength(1);
      expect(worktrees(root)).toBe(1);
    } finally {
      // Where an expectation failed, they would run on for a minute.
      for (const { child } of [ended, killed]) child.kill("SIGKILL");
    }
  });

  it("is off until enabled", async () => {
    using off = tmpDir();
    expect(await failFirst.enabled(off.path)).toBe("opt-in: [stages.fail-first] enabled = true");
  });
});

describe.concurrent("a change with nothing to judge", () => {
  it("says so when no spec changed, and when each that did is of a class that is not in the run", async () => {
    const root = repo({ "a.txt": "a" });
    write(root, { "done.toml": '[tests.e2e]\nfiles = ["c.spec.ts"]\n' });
    const run = (testClasses: readonly TestClass[]) => runFailFirst({ ...options(root), testClasses }, config());
    expect(await run(["unit"])).toEqual({
      success: true,
      output: expect.stringMatching(/^no specs added or changed since origin\/main \(\w{9}\)$/),
    });
    write(root, { "c.spec.ts": 'throw new Error("no server");\n' });
    const none = (ran: string) => ({
      success: true,
      output: expect.stringMatching(
        new RegExp(`^no specs added .* in the test classes this run includes \\(${ran}\\)\nc\\.spec\\.ts changed`),
      ),
      warnings: ["c.spec.ts changed, but this run leaves out its class (e2e), so it was not checked"],
    });
    expect(await run(["unit"])).toEqual(none("unit"));
    expect(await run([])).toEqual(none("none"));
  });

  it("leaves alone what is not Bun's to run, by the rules of `bun test` itself, and builds no base for it", async () => {
    // Installing this base fails, so a run that built it would too.
    const root = repo({
      ...withDep({ dependencies: { dep: "file:./nowhere" } }),
      "bunfig.toml": '[test]\nroot = "src"\npathIgnorePatterns = ["**/*.pw.spec.ts"]\n',
    });
    const browser = 'import { test } from "a-browser-runner";\ntest("page", () => {});\n';
    const theirs = ["e2e/x.spec.ts", "src/.hidden/x.spec.ts", "src/login.pw.spec.ts"];
    write(root, Object.fromEntries(theirs.map((path) => [path, browser])));
    write(root, { "src/loud.spec.TS": `${BUN}it("loud", () => {});\n` });
    const alone = await runFailFirst(options(root), config());
    expect(alone.success).toBe(true);
    for (const path of theirs) expect(alone.output).toContain(`${path} changed, but bun test does not run it here`);
    expect(alone.output).toContain(
      "src/loud.spec.TS changed, but Bun runs nothing when given a path with its extension in capitals: rename it",
    );
    // A path that contains theirs, and is Bun's to run: this one does need the base.
    write(root, { "src/e2e/x.spec.ts": `${BUN}it("ours", () => {});\n` });
    const { success, error } = await runFailFirst(options(root), config());
    expect(success).toBe(false);
    expect(error).toContain("the base's dependencies could not be installed:\n");
    expect(worktrees(root)).toBe(1);
  });
});

describe.concurrent("what keeps it from judging fails, in report mode too", () => {
  const failure = async (root: string, over = {}, signal?: AbortSignal) => {
    const result = await runFailFirst(options(root, signal), config(over));
    expect(result.success).toBe(false);
    return result.error ?? "";
  };

  it("a base that is not here, or shares no history, names the fix, without advice meant for a test that passes there", async () => {
    using plain = tmpDir();
    expect(await failure(plain.path)).toContain("is not in a git repository");
    const root = repo({ "a.txt": "a" });
    write(root, {
      "done.toml": '[stages.fail-first]\nenabled = true\nbase = "origin/release"\n[run]\nrerun = "off"\n',
    });
    // Enabled is all it takes to load it.
    const { code, text } = await gate(root);
    expect(code).toBe(1);
    expect(text).toContain('the base "origin/release" is not a commit here');
    expect(text).toContain("fetch-depth: 0");
    expect(text).not.toContain("assert what this change does");
    expect(await failFirst.enabled(root)).toBe(true);
    // Without the gate around it, the stage says the same: it reads done.toml itself.
    const stage = await failFirst.command(options(root) as Parameters<typeof failFirst.command>[0]);
    expect(stage).toMatchObject({ success: false, error: expect.stringContaining('the base "origin/release"') });
    const unrelated = git(root, "commit-tree", "-m", "unrelated", "HEAD^{tree}");
    write(root, { ".git/refs/remotes/origin/main": `${unrelated}\n` });
    expect(await failure(root)).toMatch(/share no commit here.*fetch-depth: 0/);
  });

  it("a report sent elsewhere, and a spec that ends the listing or does not load", async () => {
    const root = repo({ "a.txt": "a" });
    write(root, { "bunfig.toml": '[test.reporter]\njunit = "mine.xml"\n', "a.spec.ts": "" });
    expect(await failure(root)).toContain("bunfig.toml sets [test.reporter] junit");
    expect(existsSync(join(root, "mine.xml"))).toBe(false);
    write(root, { "bunfig.toml": "", "a.spec.ts": "process.exit(0);\n" });
    expect(await failure(root)).toBe(
      "bun test could not list the tests in\n  a.spec.ts: bun test ended without a report",
    );
    // Reached through a link, so Bun's messages name another path than the one the stage was given.
    write(root, { "a.spec.ts": 'import "./gone";\n' });
    const link = join(scope.dir("link-"), "link");
    symlinkSync(root, link);
    // Listed together with a file that does load, so Bun has a report, which 1.4 leaves this one out of.
    write(root, { "src/a.spec.ts": `${BUN}it("a", () => {});\n` });
    expect(await failure(link)).toMatch(
      /^bun test could not list the tests in\n {2}a\.spec\.ts: (error: )?Cannot find module '\.\/gone' from 'a\.spec\.ts'$/,
    );
  });

  it("an interrupt, a commit git cannot check out, and a git that fails", async () => {
    const root = repo({ "a.txt": "a" });
    write(root, { "a.spec.ts": `${BUN}it("a", () => {});\n` });
    expect(await failure(root, {}, AbortSignal.abort())).toBe("interrupted");
    expect(() => changedSpecs(root, "nonsense")).toThrow("git diff failed");
    const blob = git(root, "rev-parse", "HEAD:a.txt");
    rmSync(join(root, ".git/objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    expect(await failure(root)).toContain("could not check out");
    expect(worktrees(root)).toBe(1);
  });
});

describe("resultOf", () => {
  const verdict = (outcome: Verdict["outcome"], line = 1): Verdict => ({ file: "a.spec.ts", line, name: "n", outcome });

  it("is quiet when every added test failed on the base", () => {
    expect(resultOf([verdict("failed")], [], "main", "fail")).toEqual({
      success: true,
      output: "1 test(s) added since main\n1 failed there, as it should\n  a.spec.ts:1 n",
      warnings: [],
    });
  });

  it("never fails for a test that could not be tried, and names only the first of many that passed", () => {
    expect(resultOf([verdict("unresolved"), verdict("not-run"), verdict("unknown")], [], "main", "fail")).toMatchObject(
      {
        success: true,
        warnings: ["of 3 test(s) added since main: 1 did not load there; 1 not run there; 1 not judged"],
      },
    );
    const many = resultOf(
      Array.from({ length: 12 }, (_, i) => verdict("passed", i + 1)),
      [],
      "main",
      "report",
    );
    expect(resultOf([verdict("missing")], [], "main", "report").warnings?.[0]).toContain("1 not found there");
    expect(resultOf([verdict("missing"), verdict("failed")], [], "main", "fail")).toMatchObject({
      success: false,
      error: expect.stringMatching(/^1 added test\(s\) not found there.*\n.*the same in every checkout/),
    });
    expect(many.warnings).toHaveLength(12);
    expect(many.warnings?.at(-1)).toBe("and 2 more that pass without the change (--verbose)");
  });
});

describe("failingLines", () => {
  it("finds every form of it.failing where Bun puts its cases, and nothing that only mentions one", async () => {
    using dir = tmpDir("failing-");
    const source = `${BUN}import * as bun from "bun:test";
import { it as spec } from "bun:test";
const title = "variable";
const same = it;
const known = it.failing;
it.failing("failing: literal", () => {});
it.failing(\`failing: \${title}\`, () => {});
it.failing(
  "failing: " + title + " below",
  () => {},
);
it
  .failing("failing: chained", () => {});
it.failing.each([
  [1],
  [2],
])("failing: each %d", () => {});
it.failing.each\`
  n
  \${1}
\`("failing: table", () => {});
describe("d", () => { it.failing("failing: nested", () => {}); });
known("failing: alias", () => {});
spec.failing("failing: imported by another name", () => {});
same.failing("failing: on an alias", () => {});
bun.test.failing("failing: of a namespace", () => {});
(it as any).failing("failing: cast", () => {});
it.if(true).failing("failing: conditional", () => {});
const job = { failing: (name: string) => it(name, () => {}) }; job.failing("plain, of something else");
it("about it.failing", () => {});
it("plain", () => {}); // was it.failing
it("vacuous", () => {}); /* it.failing */
it.failing(
  // The bug this waits for.
  "failing: below a comment",
  () => {},
);
it.each([1])("plain each %d", () => {});
`;
    writeFileSync(dir.join("f.spec.ts"), source);
    const argv = [process.execPath, "test", "--reporter=junit", "--reporter-outfile=out.xml", "./f.spec.ts"];
    Bun.spawnSync(argv, { cwd: dir.path, stdout: "ignore", stderr: "ignore" });
    const cases = parseJunit(readFileSync(dir.join("out.xml"), "utf8")).get("f.spec.ts")?.cases ?? [];
    // Bun 1.4 takes the heading of a table for a row.
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const parser of ["oxc", "typescript"] as const) {
      const lines = await failingLines("f.spec.ts", source, async () => parser);
      const found = cases.filter((c) => lines.has(c.line)).map((c) => c.path.at(-1));
      expect(found).toEqual(cases.map((c) => c.path.at(-1)).filter((name) => name?.startsWith("failing: ")));
    }
  });
});

describe("addedCases", () => {
  it("does not take an error between a file's cases for a file that did not load", () => {
    const one = { path: ["one"], line: 1, status: "skipped" as const };
    const two = { path: ["two"], line: 2, status: "skipped" as const };
    const { added, unknown } = addedCases("a", { cases: [one, two] }, { cases: [one], loadError: "late" });
    expect(added).toEqual([two]);
    expect(unknown).toEqual([]);
  });
});
