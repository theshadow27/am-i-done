import { afterAll, describe, expect, it } from "bun:test";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { gitlessEnv, hookIndex } from "./fingerprint.js";
import { tmpDir } from "./tmp.js";

/**
 * What the stages see of a commit, through a real pre-commit hook: only git knows which index it hands to one, and
 * that differs by the way the commit is made, by the directory and by the kind of checkout.
 */
const ROOT = join(import.meta.dir, "..");
const ACCOUNT = "someaccount";
/** Too large for one sample stage, and holding a name the other looks for. */
const BAD = `${ACCOUNT}\n${"x".repeat(600 * 1024)}\n`;
const GOOD = "export {};\n";

const PLACES = ["at the top", "below the top", "in a linked worktree"] as const;
type Place = (typeof PLACES)[number];

const sample = (id: string) =>
  `export { default } from ${JSON.stringify(join(ROOT, `samples/stages/${id}.stage.ts`))};`;

const GATE = [join(ROOT, "bin/am-i-done.ts"), "--pre-commit", "--no-fail-fast"];
/**
 * What the gate does for the two samples, in one process: a whole gate for each way to commit in each place
 * would take most of a second apiece. One in each place runs it.
 */
const CALL = `
import { gitlessEnv, hookIndex } from "${ROOT}/src/fingerprint.ts";
import large from "${ROOT}/samples/stages/no-large-files.stage.ts";
import privacy from "${ROOT}/samples/stages/privacy-guard.stage.ts";
const root = process.cwd();
const options = { root, mode: "pre-commit", env: gitlessEnv(), indexFile: hookIndex(root, process.env) };
const results = [await large.command(options), await privacy.command(options)];
for (const { output } of results) if (output) console.log(output);
if (results.some((r) => !r.success)) process.exit(1);
`;

// One hook for every project: macOS checks each new executable before it first runs, which takes longer than a commit.
const hooks = tmpDir("hooks-");
afterAll(() => hooks[Symbol.dispose]());
writeFileSync(join(hooks.path, "pre-commit"), '#!/bin/sh\ncd "$BELOW" && eval "exec $RUN"\n', { mode: 0o755 });

/** A project with `stages`, two committed files and a hook that runs `script` with Bun, and git in it. */
async function project(place: Place, script: readonly string[], stages: Record<string, string> = {}) {
  const below = place === "below the top" ? "app" : ".";
  const dir = tmpDir("hook-");
  const env = {
    ...{ PATH: process.env["PATH"], TMPDIR: process.env["TMPDIR"], AM_I_DONE_AI: "0" },
    ...{ USER: ACCOUNT, HOME: dir.path, GIT_CONFIG_NOSYSTEM: "1" },
    ...{ BELOW: below, RUN: [process.execPath, ...script].map((arg) => `'${arg}'`).join(" ") },
  };
  const git = async (cwd: string, args: string[], input = "", more: Record<string, string> = {}) => {
    const child = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      ...{ cwd, env: { ...env, ...more }, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" },
    });
    const [out, err, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    return { code, text: out + err };
  };
  const main = join(dir.path, "main");
  const write = (top: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      const path = join(top, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
  };
  write(main, {
    [`${below}/done.toml`]: '[run]\nrerun = "off"\n[stages]\nrecommended = false\n',
    [`${below}/a.ts`]: GOOD,
    [`${below}/b.ts`]: GOOD,
    ...Object.fromEntries(Object.entries(stages).map(([id, text]) => [`${below}/scripts/stages/${id}.stage.ts`, text])),
  });
  await git(main, ["init", "-q"]);
  await git(main, ["add", "-A"]);
  await git(main, ["commit", "-qm", "base"]);
  await git(main, ["config", "core.hooksPath", hooks.path]);
  let top = main;
  if (place === "in a linked worktree") {
    top = join(dir.path, "linked");
    await git(main, ["worktree", "add", "-q", top]);
  }
  const cwd = join(top, below);
  return {
    cwd,
    /** git in another directory, or with more in its environment: `BELOW` is where the hook goes. */
    gitAt: (at: string, args: string[], more?: Record<string, string>) => git(at, args, "", more),
    git: (args: string[], input?: string) => git(cwd, args, input),
    write: (name: string, text: string) => writeFileSync(join(cwd, name), text),
    [Symbol.dispose]: () => dir[Symbol.dispose](),
  };
}

const SAMPLES = { large: sample("no-large-files"), privacy: sample("privacy-guard") };

/** Ways to commit a changed `a.ts`: whether it is staged first, the arguments, and what is typed. */
const COMMITS: [string, { add: boolean; args: string[]; input?: string }][] = [
  ["git add, git commit", { add: true, args: ["-m", "x"] }],
  ["git commit -a -m", { add: false, args: ["-a", "-m", "x"] }],
  ["git commit -am", { add: false, args: ["-am", "x"] }],
  ["git commit -- <path>", { add: false, args: ["-m", "x", "--", "a.ts"] }],
  ["git commit -p", { add: false, args: ["-p", "-m", "x"], input: "y\n" }],
  ["git add, git commit --amend", { add: true, args: ["--amend", "--no-edit"] }],
  ["git commit --amend -a", { add: false, args: ["--amend", "--no-edit", "-a"] }],
];

describe.each(PLACES)("a pre-commit hook in a project %s", (place) => {
  it.concurrent.each(COMMITS)("sees what %s commits", async (_name, { add, args, input }) => {
    using p = await project(place, ["-e", CALL]);
    p.write("a.ts", BAD);
    if (add) await p.git(["add", "a.ts"]);
    const { code, text } = await p.git(["commit", ...args], input);
    expect(text).toMatch(/^a\.ts: 601 KB, over/m);
    expect(text).toMatch(/^a\.ts:1$/m);
    expect(code).toBe(1);
  });

  it.concurrent("leaves alone what is changed or staged and not in the commit", async () => {
    using p = await project(place, ["-e", CALL]);
    p.write("a.ts", BAD);
    p.write("b.ts", "export const b = 1;\n");
    await p.git(["add", "a.ts"]);
    expect(await p.git(["commit", "-qm", "x", "--", "b.ts"])).toEqual({ code: 0, text: "" });
    await p.git(["reset", "-q"]);
    p.write("b.ts", "export const b = 2;\n");
    await p.git(["add", "b.ts"]);
    expect(await p.git(["commit", "-qm", "x"])).toEqual({ code: 0, text: "" });
  });

  it.concurrent("is given the index by the gate", async () => {
    using p = await project(place, GATE, SAMPLES);
    p.write("a.ts", BAD);
    const { code, text } = await p.git(["commit", "-am", "x"]);
    expect(text).toMatch(/^a\.ts: 601 KB, over/m);
    expect(text).toMatch(/^a\.ts:1$/m);
    expect(code).toBe(1);
  });
});

describe("a pre-commit hook that runs the gate in another repository", () => {
  it.concurrent("judges what is staged there, not what is being committed", async () => {
    using p = await project("at the top", ["-e", CALL]);
    const other = join(dirname(p.cwd), "other");
    const module = join(p.cwd, "module");
    // Where `git submodule add` puts the git directory, without the clone, which takes longer than the rest.
    const inside = ["--separate-git-dir", join(p.cwd, ".git/modules/module")];
    mkdirSync(join(p.cwd, ".git/modules"));
    for (const [at, where] of [[other, []] as const, [module, inside] as const]) {
      mkdirSync(at);
      writeFileSync(join(at, "a.ts"), GOOD);
      expect(await p.gitAt(at, ["init", "-q", ...where])).toEqual({ code: 0, text: "" });
      await p.gitAt(at, ["add", "-A"]);
      await p.gitAt(at, ["commit", "-qm", "base"]);
      await p.gitAt(at, ["config", "core.hooksPath", hooks.path]);
    }
    const directions = { "into a submodule": [p.cwd, module], "out of one": [module, p.cwd], beside: [p.cwd, other] };
    const said: Record<string, string> = {};
    for (const [name, [from = "", into = ""]] of Object.entries(directions)) {
      writeFileSync(join(into, "a.ts"), BAD);
      await p.gitAt(into, ["add", "a.ts"]);
      writeFileSync(join(from, "a.ts"), "export const a = 1;\n");
      said[name] = (await p.gitAt(from, ["commit", "-m", "x", "--", "a.ts"], { BELOW: into })).text;
    }
    const bad = "a.ts: 601 KB, over the 512 KB cap\na.ts:1\n";
    expect(said).toEqual({ "into a submodule": bad, "out of one": bad, beside: bad });
  });
});

describe("a commit from a person's own index", () => {
  it.concurrent("is judged by that index", async () => {
    using p = await project("at the top", ["-e", CALL]);
    const own = { GIT_INDEX_FILE: join(dirname(p.cwd), "own") };
    copyFileSync(join(p.cwd, ".git/index"), own.GIT_INDEX_FILE);
    p.write("a.ts", BAD);
    await p.gitAt(p.cwd, ["add", "a.ts"], own);
    const { code, text } = await p.gitAt(p.cwd, ["commit", "-m", "x"], own);
    expect(text).toBe("a.ts: 601 KB, over the 512 KB cap\na.ts:1\n");
    expect(code).toBe(1);
  });
});

describe("a stage run by a hook", () => {
  it.concurrent("has the index in its options, and in no environment unless it asks", async () => {
    const command = (id: string, more = "") =>
      `export default { id: "${id}", description: "x", command: ["sh", "-c", ${JSON.stringify(`echo "${id} [$GIT_INDEX_FILE] [$GIT_DIR]"; exit 1`)}]${more} };`;
    using p = await project("in a linked worktree", GATE, {
      fn: `export default { id: "fn", description: "x", command: async ({ env, indexFile }) =>
        ({ success: false, output: "fn " + [indexFile, env.GIT_INDEX_FILE, env.GIT_DIR].map(String).join(" ") }) };`,
      plain: command("plain"),
      asks: command("asks", ", sh: (o) => ({ ...o, env: { ...o.env, GIT_INDEX_FILE: o.indexFile } })"),
    });
    p.write("a.ts", "export const a = 1;\n");
    const { text } = await p.git(["commit", "-am", "x"]);
    expect(text).toMatch(/^fn \/\S+\/worktrees\/linked\/index\.lock undefined undefined$/m);
    expect(text).toContain("plain [] []");
    expect(text).toMatch(/^asks \[\/\S+\/worktrees\/linked\/index\.lock\] \[\]$/m);
  });
});

describe("hookIndex", () => {
  it("reads a relative name from the top of the working tree, and needs the file to be there", () => {
    using dir = tmpDir();
    const env = { GIT_INDEX_FILE: ".git/index", GIT_DIR: "/elsewhere" };
    expect(hookIndex(dir.path, env)).toBeUndefined();
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir.path, env: gitlessEnv() });
    mkdirSync(join(dir.path, "app"));
    const index = join(dir.path, ".git/index");
    expect(hookIndex(join(dir.path, "app"), env)).toBeUndefined();
    writeFileSync(index, "");
    expect(hookIndex(join(dir.path, "app"), env)).toEndWith(index);
    expect(hookIndex(dir.path, {})).toBeUndefined();
  });
});
