import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  closeSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

import large from "../samples/stages/no-large-files.stage.js";
import privacy from "../samples/stages/privacy-guard.stage.js";
import { gitlessEnv, hookIndex } from "./fingerprint.js";
import { tmpDir } from "./tmp.js";
import type { StageOptions } from "./types.js";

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

/** The hook starts a whole gate, as it does for a person: most of a second, so one commit in each place does it. */
const GATE = [process.execPath, join(ROOT, "bin/am-i-done.ts"), "--pre-commit", "--no-fail-fast"];

/**
 * One hook for every project: macOS checks each new executable before it first runs, which takes longer than a
 * commit. Without a gate to run it asks this process for the verdict, and waits: git takes a temporary index away
 * when the hook ends. Starting Bun for each commit instead took longer than all the rest.
 */
const HOOK = `#!/bin/sh
cd "$BELOW" || exit 9
[ -z "$GATE" ] || eval "exec $GATE"
printf '%s\\n' "$PWD" "$PATH" "$GIT_INDEX_FILE" ASKED >&2
read -r code < "$ANSWER"
exit "$code"
`;
const shared = tmpDir("hooks-");
afterAll(() => shared[Symbol.dispose]());
writeFileSync(join(shared.path, "pre-commit"), HOOK, { mode: 0o755 });

/** Named pipes, one for each hook that waits at a time. */
const answers = Array.from({ length: 24 }, (_, i) => join(shared.path, `answer-${i}`));
Bun.spawnSync(["mkfifo", ...answers]);

/** What the gate does for the two samples, for a hook in `root` that has `env`. */
async function verdict(root: string, env: Record<string, string | undefined>): Promise<string> {
  const { signal } = new AbortController();
  const options: StageOptions = {
    ...{ root, mode: "pre-commit", context: "sh", args: [], logger: console, signal, verbose: false },
    ...{ env: gitlessEnv(env), indexFile: hookIndex(root, env), failOnOutput: [] },
  };
  const results = await Promise.all([large.command(options), privacy.command(options)]);
  return results.flatMap(({ success, output }) => (success ? [] : [`${output}\n`])).join("");
}

/** Runs git, and answers the hook if it asks: with the verdict in `text`, and 1 if there is something in it. */
async function runGit(cwd: string, args: string[], env: Record<string, string | undefined>, input = "") {
  const asks = args[0] === "commit" && !env["GATE"];
  const answer = asks ? answers.pop() : undefined;
  // Open to read as well, so that neither this nor the hook waits for the other to come.
  const reply = answer === undefined ? undefined : openSync(answer, "r+");
  const child = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    ...{ cwd, env: { ...env, ANSWER: answer }, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" },
  });
  const out = child.stdout.text();
  let said = "";
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of child.stderr) {
    said += decoder.decode(chunk, { stream: true });
    const [asked, rest] = said.split("ASKED\n");
    if (reply === undefined || asked === undefined || rest === undefined) continue;
    const [root = "", PATH, GIT_INDEX_FILE] = asked.split("\n");
    text = await verdict(root, { ...env, PATH, GIT_INDEX_FILE });
    said = rest;
    writeSync(reply, text === "" ? "0\n" : "1\n");
  }
  const code = await child.exited;
  if (reply !== undefined) closeSync(reply);
  if (answer !== undefined) answers.push(answer);
  return { code, text: (await out) + text + said };
}

// On macOS `git` is a program that looks for git, and takes as long as git does.
const PATH = `${Bun.spawnSync(["git", "--exec-path"]).stdout.toString().trim()}:${process.env["PATH"]}`;
const envIn = (home: string) => ({
  ...{ PATH, TMPDIR: process.env["TMPDIR"], AM_I_DONE_AI: "0" },
  ...{ USER: ACCOUNT, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
});

/** For each place, a repository with two committed files and the hook. A project is a copy of one. */
const originals = new Map<Place, Promise<string>>();
function original(place: Place): Promise<string> {
  const made = originals.get(place) ?? makeOriginal(place);
  originals.set(place, made);
  return made;
}
async function makeOriginal(place: Place): Promise<string> {
  const home = join(shared.path, place.replaceAll(" ", "-"));
  const main = join(home, "main");
  const app = join(main, belowTop(place));
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "done.toml"), '[run]\nrerun = "off"\n[stages]\nrecommended = false\n');
  for (const name of ["a.ts", "b.ts"]) writeFileSync(join(app, name), GOOD);
  const steps = [
    ["init", "-q", "--template="],
    ["add", "-A"],
    ["-c", "core.hooksPath=/dev/null", "commit", "-qm", "base"],
    ["config", "core.hooksPath", shared.path],
    ...(place === "in a linked worktree" ? [["worktree", "add", "-q", "../linked"]] : []),
  ];
  for (const args of steps) expect(await runGit(main, args, envIn(home))).toEqual({ code: 0, text: "" });
  return home;
}

const belowTop = (place: Place): string => (place === "below the top" ? "app" : ".");

/** A project in `place`; its hook runs `gate`, or asks for the verdict on the samples. */
async function project(place: Place, gate: readonly string[] = [], stages: Record<string, string> = {}) {
  const from = await original(place);
  const dir = tmpDir("hook-");
  cpSync(from, dir.path, { recursive: true });
  const top = join(dir.path, place === "in a linked worktree" ? "linked" : "main");
  // A worktree and its repository know each other by their whole paths.
  for (const name of place === "in a linked worktree" ? ["linked/.git", "main/.git/worktrees/linked/gitdir"] : []) {
    const text = readFileSync(join(dir.path, name), "utf8");
    writeFileSync(join(dir.path, name), text.replace(realpathSync(from), realpathSync(dir.path)));
  }
  const cwd = join(top, belowTop(place));
  for (const [id, text] of Object.entries(stages)) {
    mkdirSync(join(cwd, "scripts/stages"), { recursive: true });
    writeFileSync(join(cwd, `scripts/stages/${id}.stage.ts`), text);
  }
  const env = { ...envIn(dir.path), BELOW: belowTop(place), GATE: gate.map((arg) => `'${arg}'`).join(" ") };
  return {
    cwd,
    /** Another copy of the same repository, beside this one. */
    copyTo: (path: string) => cpSync(join(from, "main"), path, { recursive: true }),
    /** git in another directory, or with more in its environment: `BELOW` is where the hook goes. */
    gitAt: (at: string, args: string[], more: Record<string, string> = {}) => runGit(at, args, { ...env, ...more }),
    git: (args: string[], input?: string) => runGit(cwd, args, env, input),
    write: (name: string, text: string) => writeFileSync(join(cwd, name), text),
    [Symbol.dispose]: () => dir[Symbol.dispose](),
  };
}

const SAMPLES = { large: sample("no-large-files"), privacy: sample("privacy-guard") };

/** Stages that fail, to have it printed, with what they are given. */
const reporter = (id: string, more = "") =>
  `export default { id: "${id}", description: "x", command: ["sh", "-c", ${JSON.stringify(`echo "${id} [$GIT_INDEX_FILE] [$GIT_DIR]"; exit 1`)}]${more} };`;
const REPORTERS = {
  fn: `export default { id: "fn", description: "x", command: async ({ env, indexFile }) =>
    ({ success: false, output: "fn " + [indexFile, env.GIT_INDEX_FILE, env.GIT_DIR].map(String).join(" ") }) };`,
  plain: reporter("plain"),
  asks: reporter("asks", ", sh: (o) => ({ ...o, env: { ...o.env, GIT_INDEX_FILE: o.indexFile } })"),
};

/** Ways to commit a changed `a.ts`, besides the `git commit -am` a whole gate sees: whether it is staged first, the arguments, and what is typed. */
const COMMITS: [string, { add: boolean; args: string[]; input?: string }][] = [
  ["git add, git commit", { add: true, args: ["-m", "x"] }],
  ["git commit -a -m", { add: false, args: ["-a", "-m", "x"] }],
  ["git commit -- <path>", { add: false, args: ["-m", "x", "--", "a.ts"] }],
  ["git commit -p", { add: false, args: ["-p", "-m", "x"], input: "y\n" }],
  ["git add, git commit --amend", { add: true, args: ["--amend", "--no-edit"] }],
  ["git commit --amend -a", { add: false, args: ["--amend", "--no-edit", "-a"] }],
];

describe.each(PLACES)("a pre-commit hook in a project %s", (place) => {
  // Also keeps the places apart: all of these commits at once are too much for a small machine.
  beforeAll(() => original(place));

  it.concurrent.each(COMMITS)("sees what %s commits", async (_name, { add, args, input }) => {
    using p = await project(place);
    p.write("a.ts", BAD);
    if (add) await p.git(["add", "a.ts"]);
    const { code, text } = await p.git(["commit", ...args], input);
    expect(text).toMatch(/^a\.ts: 601 KB, over/m);
    expect(text).toMatch(/^a\.ts:1$/m);
    expect(code).toBe(1);
  });

  it.concurrent("leaves alone what is changed or staged and not in the commit", async () => {
    using p = await project(place);
    p.write("a.ts", BAD);
    p.write("b.ts", "export const b = 1;\n");
    await p.git(["add", "a.ts"]);
    expect(await p.git(["commit", "-qm", "x", "--", "b.ts"])).toEqual({ code: 0, text: "" });
    await p.git(["reset", "-q"]);
    p.write("b.ts", "export const b = 2;\n");
    await p.git(["add", "b.ts"]);
    expect(await p.git(["commit", "-qm", "x"])).toEqual({ code: 0, text: "" });
  });

  it.concurrent("sees what git commit -am commits, through the gate, with the index in no environment", async () => {
    using p = await project(place, GATE, { ...SAMPLES, ...REPORTERS });
    p.write("a.ts", BAD);
    const { code, text } = await p.git(["commit", "-am", "x"]);
    expect(text).toMatch(/^a\.ts: 601 KB, over/m);
    expect(text).toMatch(/^a\.ts:1$/m);
    expect(code).toBe(1);
    // The index is in a stage's options, and in the environment of one that asks for it.
    const index = `/\\S+/main/\\.git${place === "in a linked worktree" ? "/worktrees/linked" : ""}/index\\.lock`;
    expect(text).toMatch(new RegExp(`^fn ${index} undefined undefined$`, "m"));
    expect(text).toContain("plain [] []");
    expect(text).toMatch(new RegExp(`^asks \\[${index}\\] \\[\\]$`, "m"));
  });
});

describe("a pre-commit hook that runs the gate in another repository", () => {
  it.concurrent("judges what is staged there, not what is being committed", async () => {
    using p = await project("at the top");
    const other = join(dirname(p.cwd), "other");
    const module = join(p.cwd, "module");
    for (const at of [other, module]) p.copyTo(at);
    // Where `git submodule add` puts the git directory, without the clone, which takes longer than the rest.
    mkdirSync(join(p.cwd, ".git/modules"));
    const inside = ["init", "-q", "--separate-git-dir", join(p.cwd, ".git/modules/module")];
    expect(await p.gitAt(module, inside)).toEqual({ code: 0, text: "" });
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
    using p = await project("at the top");
    const own = { GIT_INDEX_FILE: join(dirname(p.cwd), "own") };
    copyFileSync(join(p.cwd, ".git/index"), own.GIT_INDEX_FILE);
    p.write("a.ts", BAD);
    await p.gitAt(p.cwd, ["add", "a.ts"], own);
    const { code, text } = await p.gitAt(p.cwd, ["commit", "-m", "x"], own);
    expect(text).toBe("a.ts: 601 KB, over the 512 KB cap\na.ts:1\n");
    expect(code).toBe(1);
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
