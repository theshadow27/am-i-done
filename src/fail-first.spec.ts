import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { amIDone } from "./cli/am-i-done.js";
import { parseConfig } from "./config.js";
import { addedCases, changedSpecs, failingLines, resultOf, runFailFirst, type Verdict } from "./fail-first.js";
import { gitIn } from "./fingerprint.js";
import { parseJunit } from "./junit.js";
import { sweepScratchTrees } from "./scratch-tree.js";
import { stageArgv } from "./stage-process.js";
import failFirst from "./stages/builtin/fail-first.stage.js";
import type { TestClass } from "./test-classes.js";
import { recordingLogger } from "./testing.js";
import { sweepDeadTmpRoots, tmpDir, tmpScope } from "./tmp.js";

type Files = Record<string, string>;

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
 * A repository whose `origin/main` holds `files` and `links`. Each test makes one, and a git process
 * is slow on a loaded machine, so what is only a file under `.git` is written as one.
 */
function repo(files: Files, links: Files = {}): string {
  const root = scope.dir("repo-");
  write(root, {
    ...files,
    ".git/HEAD": "ref: refs/heads/work\n",
    ".git/config":
      "[core]\n\trepositoryformatversion = 0\n[user]\n\tname = t\n\temail = t@example.com\n[commit]\n\tgpgsign = false\n",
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

const BUN = 'import { beforeAll, describe, expect, it } from "bun:test";\n';
const SUM_SPEC = `${BUN}import { sum } from "./sum";\ndescribe("sum", () => {\n  it("adds zero", () => expect(sum(1, 0)).toBe(1));\n`;

describe("a change with every kind of added test", () => {
  let root = "";
  let project = "";

  beforeAll(() => {
    // The project is a folder of the repository, with a dependency that needs no network.
    root = repo({
      ".gitignore": "node_modules/\n.am-i-done/\n",
      "pkg/done.toml": "",
      "pkg/dep/package.json": '{ "name": "dep", "version": "1.0.0", "main": "index.ts" }',
      "pkg/dep/index.ts": "export const zero = 0;\n",
      ...Object.fromEntries(Object.entries(withDep()).map(([name, text]) => [`pkg/${name}`, text])),
      "pkg/src/sum.ts":
        'import { zero } from "dep";\nexport const sum = (a: number, b: number) => (b === zero ? a : 0);\n',
      "pkg/src/sum.spec.ts": `${SUM_SPEC}});\n`,
      "pkg/src/old-name.spec.ts": `${BUN}it("moved with its file", () => {});\n// ${"padding ".repeat(20)}\n`,
      "pkg/src/moved.spec.ts": `${BUN}it("moved as it was", () => {});\n`,
      "pkg/src/broken.spec.ts": `${BUN}import "./not-written-yet";\nit("was broken", () => {});\n`,
      "pkg/src/type.spec.ts": "export type A = 1;\n",
      "pkg/src/empty.spec.ts": "export {};\n",
      "pkg/src/exits.spec.ts": "process.exit(0);\n",
    });
    project = join(root, "pkg");
    git(root, "mv", "pkg/src/old-name.spec.ts", "pkg/src/new-name.spec.ts");
    git(root, "mv", "pkg/src/moved.spec.ts", "pkg/src/elsewhere.spec.ts");
    write(root, {
      "pkg/src/new-name.spec.ts": `${BUN}it("moved with its file", () => {});\n// ${"padding ".repeat(20)}edited\n`,
      "outside.spec.ts": `${BUN}it("is another project's", () => {});\n`,
      "pkg/src/sum.ts": "export const sum = (a: number, b: number) => a + b;\n",
      "pkg/src/sum.spec.ts": `${SUM_SPEC}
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
      "pkg/src/__snapshots__/sum.spec.ts.snap":
        "// Bun Snapshot v1, https://bun.sh/docs/test/snapshots\n\nexports[`sum snapshot 1`] = `5`;\n",
      "pkg/src/broken.spec.ts": `${BUN}it("was broken", () => {});\n`,
      "pkg/src/type.spec.ts": "export type A = 2;\n",
      "pkg/src/empty.spec.ts": `${BUN}it("first test of its file", () => {});\n`,
      "pkg/src/exits.spec.ts": `${BUN}it("no longer exits", () => {});\n`,
      "pkg/src/fresh.ts": "export const fresh = 1;\n",
    });
    commit(root);
    // Not committed, nor added.
    write(root, {
      "pkg/src/fresh.spec.ts": `${BUN}import { fresh } from "./fresh";\nit("uses the new module", () => expect(fresh).toBe(1));\n`,
    });
  });

  it("finds the specs that changed, following a rename, within the project only", () => {
    expect(changedSpecs(project, git(root, "rev-parse", "origin/main"))).toEqual([
      { path: "src/broken.spec.ts", before: "src/broken.spec.ts" },
      { path: "src/empty.spec.ts", before: "src/empty.spec.ts" },
      { path: "src/exits.spec.ts", before: "src/exits.spec.ts" },
      { path: "src/fresh.spec.ts" },
      { path: "src/new-name.spec.ts", before: "src/old-name.spec.ts" },
      { path: "src/sum.spec.ts", before: "src/sum.spec.ts" },
      { path: "src/type.spec.ts", before: "src/type.spec.ts" },
    ]);
  });

  it("sorts each added test by what it did on the base, and leaves no worktree", async () => {
    const result = await runFailFirst(options(project), config());
    const lines = (result.output ?? "").split("\n");
    const under = (heading: RegExp) => {
      const from = lines.findIndex((l) => heading.test(l)) + 1;
      const rest = lines.slice(from);
      const end = rest.findIndex((l) => !l.startsWith("  "));
      return rest.slice(0, end === -1 ? undefined : end).map((l) => l.trim().replace(/ \(.*/, ""));
    };
    expect(lines[0]).toStartWith("15 test(s) added since origin/main (");
    expect(under(/^2 passed there/)).toEqual([
      "src/empty.spec.ts:2 first test of its file",
      "src/sum.spec.ts:6 sum > vacuous",
    ]);
    expect(under(/^2 failed there/)).toEqual(["src/sum.spec.ts:7 sum > real", "src/sum.spec.ts:12 sum > snapshot"]);
    expect(under(/^2 did not load there/)).toEqual([
      "src/fresh.spec.ts:3 uses the new module",
      "src/sum.spec.ts:11 sum > dynamic",
    ]);
    expect(under(/^3 not run there/)).toEqual([
      "src/sum.spec.ts:9 sum > skipped",
      "src/sum.spec.ts:10 sum > todo",
      "src/sum.spec.ts:15 sum > hooked > behind a hook",
    ]);
    expect(under(/^6 not judged/)).toEqual([
      "src/broken.spec.ts:2 was broken",
      "src/exits.spec.ts:2 no longer exits",
      "src/sum.spec.ts:8 sum > adds zero",
      "src/sum.spec.ts:17 sum > known bug",
      "src/sum.spec.ts:19 sum > known bug, formatted",
      "src/sum.spec.ts:23 sum > no longer a bug",
    ]);
    expect(result.output).toMatch(/fresh\.spec\.ts:3 .*Cannot find module/);
    expect(result.success).toBe(true);
    expect(result.warnings).toContain("passes without the change: src/sum.spec.ts:6 sum > vacuous");
    expect(result.warnings?.at(-1)).toContain("src/type.spec.ts changed, but lists no tests here");
    expect(worktrees(root)).toBe(1);
  });
});

describe("the stage, as the gate runs it", () => {
  const VACUOUS = { "a.spec.ts": `${BUN}it("a", () => {});\n` };

  it("acts on its own repository when a hook names another, even with nothing stripped from the environment", async () => {
    const decoy = repo({ "a.txt": "a" });
    const root = repo({ "done.toml": "[stages.fail-first]\nenabled = true\n[run]\nstrip_env = []\n" });
    write(root, VACUOUS);
    const before = readdirSync(join(decoy, ".git")).sort();
    const index = readFileSync(join(decoy, ".git/index"));
    const logger = recordingLogger();
    const env = { PATH: process.env["PATH"], GIT_DIR: join(decoy, ".git"), GIT_INDEX_FILE: join(decoy, ".git/index") };
    const code = await amIDone(["--ci", "--only", "fail-first"], { cwd: root, env, console: logger, isTTY: false });
    expect(logger.text()).toContain("passes without the change: a.spec.ts:2 a");
    expect(code).toBe(0);
    expect(readdirSync(join(decoy, ".git")).sort()).toEqual(before);
    expect(readFileSync(join(decoy, ".git/index"))).toEqual(index);
    expect(worktrees(root)).toBe(1);
  });

  it("fails in mode fail, which it reads from done.toml, and is off until enabled", async () => {
    const root = repo({ "done.toml": '[stages.fail-first]\nenabled = true\nmode = "fail"\n' });
    write(root, VACUOUS);
    const result = await failFirst.command({ ...options(root) } as Parameters<typeof failFirst.command>[0]);
    expect(result).toMatchObject({
      success: false,
      error: expect.stringMatching(/^1 added test\(s\) passed there: passes without the change\n {2}→ .*assert what/),
    });
    expect(await failFirst.enabled(root)).toBe(true);
    using off = tmpDir();
    expect(await failFirst.enabled(off.path)).toBe("opt-in: [stages.fail-first] enabled = true");
  });

  it("gives a test the time its class does, and leaves alone a class that is not in the run", async () => {
    const root = repo({
      "done.toml": `[tests.unit]
files = ["a.spec.ts"]
[tests.integration]
files = ["b.spec.ts"]
test_timeout_ms = 50
[tests.e2e]
files = ["c.spec.ts"]
`,
      "work.ts": "export const work = () => Bun.sleep(300);\n",
    });
    const spec = `${BUN}import { work } from "./work";\nit("works in time", async () => { await work(); });\n`;
    write(root, { "work.ts": "export const work = () => {};\n", "a.spec.ts": spec, "b.spec.ts": spec });
    // Loading it is enough to need what is not here.
    write(root, { "c.spec.ts": 'throw new Error("no server");\n' });
    const run = (testClasses: readonly TestClass[]) => runFailFirst({ ...options(root), testClasses }, config());
    const left = "c.spec.ts changed, but this run leaves out its class (e2e), so it was not checked";
    const { output, warnings } = await run(["unit", "integration"]);
    expect(output).toContain("1 passed there: passes without the change\n  a.spec.ts:3 works in time\n");
    expect(output).toContain("1 failed there, as it should\n  b.spec.ts:3 works in time");
    expect(output).toEndWith(left);
    expect(warnings?.at(-1)).toBe(left);

    for (const path of ["a.spec.ts", "b.spec.ts"]) rmSync(join(root, path));
    const none = (ran: string) => ({
      success: true,
      output: expect.stringMatching(
        new RegExp(`^no specs added .* in the test classes this run includes \\(${ran}\\)\nc\\.spec\\.ts changed`),
      ),
      warnings: [left],
    });
    expect(await run(["unit"])).toEqual(none("unit"));
    expect(await run([])).toEqual(none("none"));
  });

  it("says so when no spec changed", async () => {
    expect(await runFailFirst(options(repo({ "a.spec.ts": "" })), config())).toEqual({
      success: true,
      output: expect.stringMatching(/^no specs added or changed since origin\/main \(\w{9}\)$/),
    });
  });
});

describe("installing the base", () => {
  it("runs no script of the base or of a dependency it trusts, so the repository's config and hooks stay as they are", async () => {
    const ran = join(scope.dir("ran-"), "ran");
    const script = (name: string) =>
      `echo ${name} >> ${ran}; git config core.hooksPath elsewhere; echo x > "$(git rev-parse --git-common-dir)/hooks/pre-commit"`;
    const scripts = Object.fromEntries(["preinstall", "postinstall", "prepare"].map((name) => [name, script(name)]));
    const root = repo({
      ".gitignore": "node_modules/\n",
      "dep/package.json": JSON.stringify({ name: "dep", version: "1.0.0", scripts: { postinstall: script("dep") } }),
      ...withDep({ scripts, trustedDependencies: ["dep"] }, { trustedDependencies: ["dep"] }),
    });
    write(root, {
      "a.spec.ts": `${BUN}import "dep/package.json";\nit("a", () => {});\n`,
      "node_modules/dep/package.json": '{ "name": "dep" }',
    });
    const state = () => [readFileSync(join(root, ".git/config"), "utf8"), readdirSync(join(root, ".git/hooks")).sort()];
    const before = state();
    expect(await runFailFirst(options(root), config())).toMatchObject({
      output: expect.stringContaining("1 passed there"),
    });
    expect(existsSync(ran) ? readFileSync(ran, "utf8") : "").toBe("");
    expect(state()).toEqual(before);
  });
});

describe("a bunfig.toml that differs between the change and the base", () => {
  const VACUOUS = `${BUN}describe("sum", () => { it("vacuous", () => expect(1).toBe(1)); });\nit("fails", () => expect(1).toBe(2));\n`;
  const failMode = (root: string) => runFailFirst(options(root), config({ mode: "fail" }));

  const SHAPE = "[test]\nrerunEach = 2\npathIgnorePatterns = ['nothing/**']\n[test.reporter]\njunitSuites = 'flat'\n";
  it.each([
    ["the change", "", SHAPE],
    ["the base", SHAPE.replace("nothing/", ""), ""],
  ])("does not hide a vacuous test when %s sends the report into another shape", async (_, there, here) => {
    const root = repo({ "bunfig.toml": there });
    write(root, { "a.spec.ts": VACUOUS, "bunfig.toml": here });
    const result = await failMode(root);
    expect(result.error).toStartWith("1 added test(s) passed there");
    expect(result.output).toStartWith("2 test(s) added");
  });

  it("fails for a test the base's report does not have, though its file loaded", async () => {
    const root = repo({ "a.txt": "a" });
    write(root, { "a.spec.ts": `${BUN}it(process.cwd(), () => {});\nit("fails", () => expect(1).toBe(2));\n` });
    const result = await failMode(root);
    expect(result.error).toStartWith("1 added test(s) not found there");
    expect(result.error).toContain("the same in every checkout");
  });
});

describe("a changed spec that is not Bun's to run", () => {
  it("is left alone, by the rules of `bun test` itself, and builds no base for it", async () => {
    // Installing this base fails, so a run that built it would too.
    const root = repo({
      "package.json": '{ "name": "p", "dependencies": { "dep": "file:./nowhere" } }',
      "bunfig.toml": '[test]\nroot = "src"\npathIgnorePatterns = ["**/*.pw.spec.ts"]\n',
    });
    const browser = 'import { test } from "a-browser-runner";\ntest("page", () => {});\n';
    const theirs = ["e2e/x.spec.ts", "src/.hidden/x.spec.ts", "src/login.pw.spec.ts"];
    write(root, Object.fromEntries(theirs.map((path) => [path, browser])));
    const alone = await runFailFirst(options(root), config());
    expect(alone.success).toBe(true);
    for (const path of theirs) expect(alone.output).toContain(`${path} changed, but bun test does not run it here`);
    write(root, { "src/loud.spec.TS": `${BUN}it("loud", () => {});\n` });
    expect((await runFailFirst(options(root), config())).output).toContain(
      "src/loud.spec.TS changed, but Bun runs nothing when given a path with its extension in capitals: rename it",
    );
    // A path that contains theirs, and is Bun's to run: this one does need the base.
    write(root, { "src/e2e/x.spec.ts": `${BUN}it("ours", () => {});\n` });
    expect((await runFailFirst(options(root), config())).error).toContain("could not be installed");
  });
});

describe("a base with symlinks", () => {
  it("writes nothing outside the scratch tree", async () => {
    const outside = scope.dir("outside-");
    const original = { "a.spec.ts": "original", "a.spec.ts.snap": "original", "keep/b.spec.ts": "original" };
    write(outside, { ...original, "modules/x": "original", "pkg/x": "original" });
    const contents = () =>
      [...new Bun.Glob("**/*").scanSync({ cwd: outside, dot: true })]
        .sort()
        .map((path) => [path, readFileSync(join(outside, path), "utf8")]);
    const before = contents();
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
    const root = repo(
      {
        "dep/package.json": '{ "name": "dep", "version": "1.0.0" }',
        "lib.ts": "export const one = 1;\n",
        ...withDep(),
      },
      links,
    );
    for (const path of Object.keys(links)) rmSync(join(root, path));
    const spec = `${BUN}it("snapshot", () => expect(1).toMatchSnapshot());\n`;
    const snapshot = "// Bun Snapshot v1, https://bun.sh/docs/test/snapshots\n\nexports[`snapshot 1`] = `1`;\n";
    write(root, {
      "a.spec.ts": spec,
      "__snapshots__/a.spec.ts.snap": snapshot,
      // It passes, so it runs a second time, in a second tree.
      "linked/b.spec.ts": `${BUN}import { existsSync, writeFileSync } from "node:fs";
it("b", () => { if (existsSync("loose")) writeFileSync("loose/x", "written"); });\n`,
      "folder/c.spec.ts": `${BUN}it("c", () => {});\n`,
      "absent.spec.ts": `${BUN}it("absent", () => {});\n`,
      // Passes only if the copy did not go through the link, over lib.ts.
      "within.spec.ts": `${BUN}import { one } from "./lib";\nit("within", () => expect(one).toBe(1));\n`,
    });
    const result = await runFailFirst(options(root), config());
    expect(contents()).toEqual(before);
    expect(result.output).toContain("3 passed there");
    // What these two held on the base was outside the repository, so what they add is not known.
    const why = "it was a symlink to a file outside the repository, or to none";
    expect(result.output).toContain("2 not judged\n  a.spec.ts:2 snapshot");
    expect(result.output).toContain(
      `absent.spec.ts:2 absent (the base's own version of the file lists no tests: ${why})`,
    );
  });

  it("keeps a link that stays inside the repository, with the temp root itself behind a link", async () => {
    const root = repo(
      { "done.toml": "[stages.fail-first]\nenabled = true\n", "real/one.ts": "export const one = 1;\n" },
      { folder: "real", "file.ts": "real/one.ts" },
    );
    write(root, {
      "a.spec.ts": `${BUN}import { one } from "./folder/one";\nimport { one as same } from "./file";\nit("a", () => expect(one).toBe(same));\n`,
    });
    const link = join(scope.dir("tmpdir-"), "link");
    symlinkSync(scope.dir("tmpdir-real-"), link);
    const logger = recordingLogger();
    const env = { PATH: process.env["PATH"], TMPDIR: link };
    await amIDone(["--ci", "--only", "fail-first"], { cwd: root, env, console: logger, isTTY: false });
    expect(logger.text()).toContain("passes without the change: a.spec.ts:4 a");
  });
});

describe("a base test that takes the scratch tree from its repository", () => {
  it.each([
    ["removes .git", 'rmSync(".git")'],
    ["points .git at the developer's repository", 'writeFileSync(".git", `gitdir: ${process.env["VICTIM"]}/.git`)'],
  ])("leaves the developer's work alone when it %s, with the temp root inside the project", async (_, act) => {
    const root = repo({ ".gitignore": ".tmp/\n.am-i-done/\n", "work.txt": "committed\n" });
    write(root, {
      ".tmp/keep": "",
      "work.txt": "not committed\n",
      "notes.txt": "not added\n",
      // It passes, so it is about to be accused, and that takes a clean tree.
      "a.spec.ts": `${BUN}import { rmSync, writeFileSync } from "node:fs";\nit("a", () => { ${act}; });\nvoid [rmSync, writeFileSync];\n`,
      "done.toml": "[stages.fail-first]\nenabled = true\n",
    });
    const state = () => [
      ...["work.txt", "notes.txt", "a.spec.ts", ".git/HEAD"].map((path) => readFileSync(join(root, path), "utf8")),
      git(root, "status", "--porcelain"),
      worktrees(root),
    ];
    const before = state();
    const logger = recordingLogger();
    const env = { PATH: process.env["PATH"], TMPDIR: join(root, ".tmp"), VICTIM: root };
    await amIDone(["--ci", "--only", "fail-first"], { cwd: root, env, console: logger, isTTY: false });
    expect(state()).toEqual(before);
    expect(logger.text()).toContain("passes without the change: a.spec.ts:3 a");
  });
});

describe("an added snapshot test", () => {
  const { CI: _, ...local } = process.env;
  it.each([
    ["locally", local, "passed"],
    ["in CI", { ...local, CI: "true" }, "failed"],
  ])("is not judged %s while it has no snapshot, and is once it has one", async (_, env, seesNoCi) => {
    const root = repo({ ".gitignore": "*.ignored\n" });
    write(root, {
      "a.spec.ts": `${BUN}it("new", () => expect(1).toMatchSnapshot());
it("new inline", () => expect(1).toMatchInlineSnapshot());
it("kept", () => expect(1).toMatchSnapshot());
it("kept inline", () => expect(1).toMatchInlineSnapshot("1"));
it("sees no CI", () => expect(process.env["CI"]).toBeUndefined());
it("vacuous", () => {});
`,
      "__snapshots__/a.spec.ts.snap":
        "// Bun Snapshot v1, https://bun.sh/docs/test/snapshots\n\nexports[`kept 1`] = `1`;\n",
      // Bun can put a snapshot anywhere, and git may be told to ignore it.
      "b.spec.ts": `${BUN}it("file", () => expect("x").toMatchFileSnapshot("./deep/kept.ignored"));\nit("beside it", () => {});\n`,
    });
    const result = await runFailFirst({ ...options(root), env }, config());
    const lines = (result.output ?? "").split("\n");
    const under = (outcome: string) => lines.slice(lines.findIndex((l) => l.includes(` ${outcome}`)) + 1);
    const passed = under("passed there");
    for (const name of ["a.spec.ts:4 kept", "a.spec.ts:5 kept inline", "a.spec.ts:7 vacuous", "b.spec.ts:3 beside it"])
      expect(
        passed.slice(
          0,
          passed.findIndex((l) => !l.startsWith("  ")),
        ),
      ).toContain(`  ${name}`);
    expect(under(`${seesNoCi} there`)).toContain("  a.spec.ts:6 sees no CI");
    // Bun 1.4 has no toMatchFileSnapshot, so there the test fails as any other.
    const file = "toMatchFileSnapshot" in expect("x") ? ["  b.spec.ts:2 file (it has no snapshot there)"] : [];
    expect(under("not judged")).toEqual([
      "  a.spec.ts:2 new (it has no snapshot there)",
      "  a.spec.ts:3 new inline (it has no snapshot there)",
      ...file,
    ]);
  });

  it("is not judged by the base's snapshot file when the change deletes that", async () => {
    const snap = "__snapshots__/a.spec.ts.snap";
    const root = repo({
      "a.spec.ts": `${BUN}it("old", () => {});\n`,
      [snap]: "// Bun Snapshot v1, https://bun.sh/docs/test/snapshots\n\nexports[`new 1`] = `2`;\n",
    });
    rmSync(join(root, snap));
    write(root, { "a.spec.ts": `${BUN}it("old", () => {});\nit("new", () => expect(1).toMatchSnapshot());\n` });
    const result = await runFailFirst(options(root), config());
    expect(result.output).toContain("  a.spec.ts:3 new (it has no snapshot there)");
  });
});

describe("what keeps it from judging fails, in report mode too", () => {
  const failure = async (root: string, over = {}, signal?: AbortSignal) => {
    const result = await runFailFirst(options(root, signal), config(over));
    expect(result.success).toBe(false);
    return result.error ?? "";
  };

  it("a base that is not here, or shares no history, names the fix", async () => {
    using plain = tmpDir();
    expect(await failure(plain.path)).toContain("is not in a git repository");
    const root = repo({ "a.txt": "a" });
    const missing = await failure(root, { base: "origin/release" });
    expect(missing).toContain('the base "origin/release" is not a commit here');
    expect(missing).toContain("fetch-depth: 0");
    git(root, "checkout", "-q", "--orphan", "alone");
    write(root, { "a.txt": "unrelated" });
    commit(root);
    expect(await failure(root)).toMatch(/share no commit here.*fetch-depth: 0/);
  });

  it("without advice meant for a test that passes there", async () => {
    const root = repo({ "done.toml": "[stages.fail-first]\nenabled = true\n[run]\nrerun = 'off'\n" });
    rmSync(join(root, ".git/refs/remotes/origin/main"));
    const io = { cwd: root, env: { PATH: process.env["PATH"] }, console: recordingLogger(), isTTY: false };
    // Enabled is all it takes to load it.
    expect(await amIDone(["--ci", "--only", "fail-first"], io)).toBe(1);
    expect(io.console.text()).toContain('the base "origin/main" is not a commit here');
    expect(io.console.text()).not.toContain("assert what this change does");
  });

  it("a base whose dependencies do not install", async () => {
    const root = repo(withDep({ dependencies: { dep: "file:./nowhere" } }));
    write(root, { "a.spec.ts": `${BUN}it("a", () => {});\n` });
    expect(await failure(root)).toContain("the base's dependencies could not be installed:\n");
    expect(worktrees(root)).toBe(1);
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
    // Beside a file the same filter matches, which gives Bun something to report.
    write(root, { "src/a.spec.ts": `${BUN}it("a", () => {});\n` });
    expect(await failure(link)).toContain("Cannot find module './gone' from 'a.spec.ts'");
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

describe("a stage that is ended", () => {
  /** Start the stage on a change whose test never finishes on the base, and wait until it runs there. */
  async function hanging() {
    const root = repo({ "ready.txt": "" });
    const marker = join(scope.dir("marker-"), "started");
    const spec = `${BUN}import { writeFileSync } from "node:fs";
it("hangs", async () => { writeFileSync(${JSON.stringify(marker)}, ""); await Bun.sleep(60_000); }, 60_000);\n`;
    write(root, { "a.spec.ts": spec, "done.toml": "[stages.fail-first]\nenabled = true\n" });
    const result = join(scope.dir("result-"), "result.json");
    const child = Bun.spawn(
      stageArgv({
        module: join(import.meta.dir, "stages/builtin/fail-first.stage.ts"),
        id: "fail-first",
        args: [],
        root,
        context: "ci",
        mode: "ci",
        verbose: false,
        result,
      }),
      { stdout: "ignore", stderr: "ignore" },
    );
    while (!existsSync(marker) && child.exitCode === null) await Bun.sleep(10);
    expect(worktrees(root)).toBe(2);
    return { root, child, result };
  }

  it("takes its worktree with it", async () => {
    const { root, child, result } = await hanging();
    child.kill("SIGTERM");
    await child.exited;
    expect(worktrees(root)).toBe(1);
    expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ success: false, error: "interrupted" });
  });

  it("leaves an entry only when killed outright, which the next run removes", async () => {
    const { root, child } = await hanging();
    expect(sweepScratchTrees(root)).toEqual([]);
    child.kill("SIGKILL");
    await child.exited;
    expect(worktrees(root)).toBe(2);
    sweepDeadTmpRoots();
    expect(sweepScratchTrees(root)).toHaveLength(1);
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
