import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { StageOptions } from "am-i-done";
import { tmpDir } from "am-i-done/tmp";

import stage from "./privacy-guard.stage.js";

// Built at run time so this spec holds no path of its own to match.
const NAME = "someone";
const leak = (name: string) => ["/", "home", "/", name, "/project"].join("");

const cleanEnv = () => {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  return { ...env, USER: NAME, LOGNAME: "", HOME: "/" };
};

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    env: cleanEnv(),
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

function repo() {
  const dir = tmpDir();
  git(dir.path, "init", "-q");
  writeFileSync(join(dir.path, "a.txt"), "fine\n");
  git(dir.path, "add", "-A");
  git(dir.path, "commit", "-q", "-m", "init");
  return dir;
}

const run = (root: string, mode: string, env = cleanEnv()) =>
  stage.command({ root, mode, env } as unknown as StageOptions);

describe("privacy-guard", () => {
  it("passes a tree without the name", async () => {
    using dir = repo();
    expect(await run(dir.path, "default")).toEqual({ success: true });
  });

  it("finds a tracked line in the whole tree, ignoring words that merely contain the name", async () => {
    using dir = repo();
    writeFileSync(join(dir.path, "b.txt"), `ok\nsomeones are fine\n${leak(NAME)}\n`);
    git(dir.path, "add", "-A");
    const result = await run(dir.path, "default");
    expect(result).toMatchObject({ success: false, output: "b.txt:3" });
  });

  it("checks only added staged lines before a commit", async () => {
    using dir = repo();
    writeFileSync(join(dir.path, "a.txt"), `fine\n${leak(NAME)}\n`);
    git(dir.path, "add", "-A");
    expect(await run(dir.path, "pre-commit")).toMatchObject({ success: false, output: "a.txt:2" });
    git(dir.path, "commit", "-q", "-m", "leak");
    writeFileSync(join(dir.path, "a.txt"), "fine\n");
    git(dir.path, "add", "-A");
    expect(await run(dir.path, "pre-commit")).toEqual({ success: true });
  });

  it("is off in CI and ignores generic account names and home directories", async () => {
    expect(stage).toMatchObject({ ci: false });
    using dir = repo();
    writeFileSync(join(dir.path, "b.ts"), `import { run } from "./runner.js";\nconst p = "${leak("runner")}";\n`);
    git(dir.path, "add", "-A");
    for (const user of ["runner", "node", "Ubuntu", "root"]) {
      const env = { ...cleanEnv(), USER: user, HOME: `/home/${user}` };
      expect(await run(dir.path, "default", env)).toEqual({ success: true, output: "no account name to look for" });
    }
  });

  it("reads the staged diff however git is configured to print it", async () => {
    using dir = repo();
    const settings = {
      "color.ui": "always",
      "diff.noprefix": "true",
      "diff.mnemonicPrefix": "true",
      "diff.external": "false",
      "diff.interHunkContext": "9",
      "diff.shout.textconv": "echo converted",
    };
    for (const [key, value] of Object.entries(settings)) git(dir.path, "config", key, value);
    writeFileSync(join(dir.path, ".gitattributes"), "*.txt diff=shout\n");
    writeFileSync(join(dir.path, "a.txt"), `${leak(NAME)}\nfine\n${leak(NAME)}\n`);
    git(dir.path, "add", "-A");
    expect(await run(dir.path, "pre-commit")).toMatchObject({ success: false, output: "a.txt:1\na.txt:3" });
  });

  it("reads the tracked files however git is configured to print them", async () => {
    using dir = repo();
    const app = join(dir.path, "app");
    mkdirSync(app);
    for (const key of ["grep.column", "grep.fullName", "core.quotePath"]) git(dir.path, "config", key, "true");
    git(dir.path, "config", "color.ui", "always");
    writeFileSync(join(app, "é.txt"), `fine\n${leak(NAME)}\n`);
    git(dir.path, "add", "-A");
    expect(await run(app, "default")).toMatchObject({ success: false, output: "é.txt:2" });
  });

  it("checks the whole commit from a project below the top of its repository", async () => {
    using dir = repo();
    const app = join(dir.path, "app");
    mkdirSync(app);
    writeFileSync(join(app, "before.txt"), "fine\n".repeat(20));
    git(dir.path, "add", "-A");
    git(dir.path, "commit", "-q", "-m", "app");
    // Set by some people for their own reading; it would hide everything outside the project.
    git(dir.path, "config", "diff.relative", "true");
    git(app, "mv", "before.txt", "renamed.txt");
    writeFileSync(join(app, "renamed.txt"), `${"fine\n".repeat(20)}${leak(NAME)}\n`);
    writeFileSync(join(app, "two words.txt"), `${leak(NAME)}\n`);
    writeFileSync(join(app, "é.txt"), `${leak(NAME)}\n`);
    writeFileSync(join(dir.path, "outside.txt"), `${leak(NAME)}\n`);
    git(dir.path, "add", "-A");
    writeFileSync(join(app, "untracked.txt"), `${leak(NAME)}\n`);
    expect(await run(app, "pre-commit")).toMatchObject({
      success: false,
      output: "renamed.txt:21\ntwo words.txt:1\né.txt:1\n../outside.txt:1",
    });
    expect(await run(app, "default")).toMatchObject({
      success: false,
      output: "renamed.txt:21\ntwo words.txt:1\né.txt:1",
    });
  });

  it("reads an added line that looks like a diff header", async () => {
    using dir = repo();
    writeFileSync(join(dir.path, "a.txt"), `fine\n++ ${leak(NAME)}\n++ b/other.txt\n${leak(NAME)}\n`);
    git(dir.path, "add", "-A");
    expect(await run(dir.path, "pre-commit")).toMatchObject({ success: false, output: "a.txt:2\na.txt:4" });
  });

  it("matches the home directory from HOME", async () => {
    using dir = repo();
    mkdirSync(join(dir.path, "d"));
    writeFileSync(join(dir.path, "d/c.txt"), "path=/srv/people/tester/x\n");
    git(dir.path, "add", "-A");
    const env = { ...cleanEnv(), USER: "", HOME: "/srv/people/tester" };
    expect(await run(dir.path, "default", env)).toMatchObject({ success: false, output: "d/c.txt:1" });
  });

  it("uses the OS home directory when HOME is empty, and has nothing to do without any name", async () => {
    using dir = repo();
    const env = { ...cleanEnv(), USER: "", LOGNAME: "", HOME: "" };
    expect(await run(dir.path, "default", env)).toMatchObject({ success: true });
    expect(await run(dir.path, "default", { ...env, HOME: "/" })).toEqual({
      success: true,
      output: "no account name to look for",
    });
  });

  it("fails when git cannot run", async () => {
    using dir = tmpDir();
    expect(await run(dir.path, "default")).toMatchObject({ success: false, error: "git grep failed" });
    expect(await run(dir.path, "pre-commit")).toMatchObject({ success: false, error: "git diff --cached failed" });
  });
});
