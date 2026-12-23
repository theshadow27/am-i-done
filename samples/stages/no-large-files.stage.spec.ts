import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { StageOptions } from "am-i-done";
import { tmpDir } from "am-i-done/tmp";

import stage from "./no-large-files.stage.js";

const env = () => {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) out[key] = value;
  return out;
};

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    env: env(),
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

const run = (root: string, mode = "default") => stage.command({ root, mode, env: env() } as unknown as StageOptions);

function repo() {
  const dir = tmpDir();
  git(dir.path, "init", "-q");
  // A clean-filter-less `lfs` attribute is enough: the stage reads the attribute, not the LFS binary.
  writeFileSync(join(dir.path, ".gitattributes"), "*.pdf filter=lfs\n");
  writeFileSync(join(dir.path, "a.ts"), "export {};\n");
  git(dir.path, "add", "-A");
  git(dir.path, "commit", "-q", "-m", "init");
  return dir;
}

describe("no-large-files", () => {
  it("passes small text files and LFS-tracked binaries", async () => {
    using dir = repo();
    writeFileSync(join(dir.path, "doc.pdf"), "pointer");
    git(dir.path, "add", "-A");
    expect(await run(dir.path)).toEqual({ success: true });
  });

  it("passes a repo with nothing tracked", async () => {
    using dir = tmpDir();
    git(dir.path, "init", "-q");
    expect(await run(dir.path)).toEqual({ success: true });
  });

  it("flags a large file and a binary type that are not in LFS", async () => {
    using dir = repo();
    writeFileSync(join(dir.path, "big.txt"), "x".repeat(600 * 1024));
    writeFileSync(join(dir.path, "logo.PNG"), "tiny");
    git(dir.path, "add", "-A");
    const result = await run(dir.path);
    expect(result).toMatchObject({
      success: false,
      output: "big.txt: 600 KB, over the 512 KB cap\nlogo.PNG: binary type",
    });
  });

  it("checks only staged files before a commit", async () => {
    using dir = repo();
    writeFileSync(join(dir.path, "old.zip"), "z");
    git(dir.path, "add", "-A");
    git(dir.path, "commit", "-q", "-m", "old");
    writeFileSync(join(dir.path, "b.ts"), "export {};\n");
    git(dir.path, "add", "-A");
    expect(await run(dir.path, "pre-commit")).toEqual({ success: true });
    writeFileSync(join(dir.path, "new.mp4"), "v");
    git(dir.path, "add", "-A");
    expect(await run(dir.path, "pre-commit")).toMatchObject({ success: false, output: "new.mp4: binary type" });
  });

  it("checks staged files of a project below the top of its repository", async () => {
    using dir = repo();
    const app = join(dir.path, "app");
    mkdirSync(app);
    writeFileSync(join(app, "old.zip"), "committed before");
    writeFileSync(join(app, "before.zip"), "to be renamed");
    git(dir.path, "add", "-A");
    git(dir.path, "commit", "-q", "-m", "old");
    git(app, "mv", "before.zip", "after.zip");
    writeFileSync(join(app, "new.mp4"), "v");
    writeFileSync(join(app, "é ü.mp4"), "v");
    writeFileSync(join(app, "doc.pdf"), "pointer");
    git(dir.path, "add", "-A");
    writeFileSync(join(app, "untracked.mp4"), "v");
    writeFileSync(join(dir.path, "outside.mp4"), "v");
    git(dir.path, "add", "outside.mp4");
    expect(await run(app, "pre-commit")).toMatchObject({
      success: false,
      output: "after.zip: binary type\nnew.mp4: binary type\né ü.mp4: binary type",
    });
  });

  it("goes by the staged .gitattributes, not by one that will not be in the commit", async () => {
    using dir = repo();
    writeFileSync(join(dir.path, "new.mp4"), "v");
    git(dir.path, "add", "new.mp4");
    writeFileSync(join(dir.path, ".gitattributes"), "*.mp4 filter=lfs\n");
    expect(await run(dir.path, "pre-commit")).toMatchObject({ success: false, output: "new.mp4: binary type" });
    git(dir.path, "add", ".gitattributes");
    expect(await run(dir.path, "pre-commit")).toEqual({ success: true });
  });

  it("fails when git cannot run", async () => {
    using dir = tmpDir();
    await expect(run(dir.path)).rejects.toThrow("git ls-files failed");
  });
});
