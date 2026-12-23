import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  findPass,
  nodeModulesFingerprint,
  PASSES_FILE,
  PASSES_KEPT,
  recordPass,
  stateKey,
  worktreeState,
} from "./cache.js";
import { gitIn } from "./fingerprint.js";
import { tmpDir } from "./tmp.js";

function repo() {
  const dir = tmpDir();
  const git = gitIn(dir.path);
  git.run(["init", "-q"]);
  writeFileSync(join(dir.path, "a.ts"), "1");
  return { dir, git };
}

const input = { context: "sh", mode: "default", env: { A: "1", PWD: "/x" }, today: "2026-06-15" };

describe("worktreeState", () => {
  // The ids git holds, loose or packed: counting files under .git/objects breaks when git packs them.
  const objects = (dir: string) => gitIn(dir).run(["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]);

  it("changes with tracked, untracked and deleted files, and writes nothing to git", () => {
    const { dir, git } = repo();
    using _ = dir;
    git.run(["add", "a.ts"]);
    git.run(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a"]);
    const stored = objects(dir.path);
    const seen = [worktreeState(git, dir.path)];
    writeFileSync(join(dir.path, "b.ts"), "x".repeat(100_000));
    seen.push(worktreeState(git, dir.path));
    writeFileSync(join(dir.path, "b.ts"), "y".repeat(100_000));
    seen.push(worktreeState(git, dir.path));
    writeFileSync(join(dir.path, "a.ts"), "2");
    seen.push(worktreeState(git, dir.path));
    rmSync(join(dir.path, "a.ts"));
    seen.push(worktreeState(git, dir.path));
    expect(new Set(seen).size).toBe(5);
    expect(objects(dir.path)).toBe(stored);
    expect(git.run(["diff", "--cached", "--name-only"])).toBe("");
  });

  it("looks inside a changed submodule", () => {
    const { dir, git } = repo();
    using _ = dir;
    const sub = join(dir.path, "sub");
    mkdirSync(sub);
    const inner = gitIn(sub);
    inner.run(["init", "-q"]);
    writeFileSync(join(sub, "s.ts"), "1");
    inner.run(["add", "."]);
    inner.run(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "s"]);
    git.run(["add", "sub"]);
    const before = worktreeState(git, dir.path);
    writeFileSync(join(sub, "s.ts"), "2");
    expect(worktreeState(git, dir.path)).not.toBe(before);
  });

  it("is undefined outside a repository", () => {
    using dir = tmpDir();
    expect(worktreeState(gitIn(dir.path), dir.path)).toBeUndefined();
  });
});

describe("nodeModulesFingerprint", () => {
  it("changes with installs and links, and says when there is nothing installed", () => {
    using dir = tmpDir();
    expect(nodeModulesFingerprint(dir.path)).toBe("absent");
    mkdirSync(join(dir.path, "node_modules/@scope/pkg"), { recursive: true });
    const scoped = nodeModulesFingerprint(dir.path);
    symlinkSync("/elsewhere", join(dir.path, "node_modules/linked"));
    const linked = nodeModulesFingerprint(dir.path);
    mkdirSync(join(dir.path, "node_modules/.bun/zod@4.0.0"), { recursive: true });
    expect(new Set([scoped, linked, nodeModulesFingerprint(dir.path)]).size).toBe(3);
  });
});

describe("stateKey", () => {
  it("changes with the tree, the environment, .env files, mode and date, but not volatile variables", () => {
    const { dir, git } = repo();
    using _ = dir;
    const key = stateKey(dir.path, git, input);
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(stateKey(dir.path, git, { ...input, env: { A: "1", PWD: "/y", SHLVL: "3" } })).toBe(key);
    const others = [
      stateKey(dir.path, git, { ...input, env: { A: "2" } }),
      stateKey(dir.path, git, { ...input, mode: "ci" }),
      stateKey(dir.path, git, { ...input, today: "2026-06-16" }),
    ];
    writeFileSync(join(dir.path, ".env"), "X=1");
    others.push(stateKey(dir.path, git, input));
    writeFileSync(join(dir.path, "a.ts"), "changed");
    others.push(stateKey(dir.path, git, input));
    expect(new Set([key, ...others]).size).toBe(6);
  });

  it("changes with what is staged, in the index the hook names, while the working tree stays the same", () => {
    const { dir, git } = repo();
    using _ = dir;
    const file = join(dir.path, "a.ts");
    const stage = (text: string, env = {}) => {
      writeFileSync(file, text);
      git.run(["add", "a.ts"], env);
      writeFileSync(file, "1");
    };
    stage("2");
    const first = stateKey(dir.path, git, input);
    stage("3");
    const second = stateKey(dir.path, git, input);
    const index = join(dir.path, ".git/other");
    stage("4", { GIT_INDEX_FILE: index });
    expect(stateKey(dir.path, git, input)).toBe(second);
    expect(new Set([first, second, stateKey(dir.path, git, { ...input, index })]).size).toBe(3);
  });

  it("is undefined when the tree cannot be read", () => {
    using dir = tmpDir();
    expect(stateKey(dir.path, gitIn(dir.path), input)).toBeUndefined();
  });
});

describe("findPass / recordPass", () => {
  const now = new Date("2026-06-15T12:00:00Z");
  const minutes = (n: number) => new Date(now.getTime() - n * 60_000);

  it("finds the newest fresh pass under the key", () => {
    const { dir, git } = repo();
    using _ = dir;
    expect(findPass(git, "k", now, 3_600_000)).toBeUndefined();
    recordPass(git, "k", minutes(90));
    expect(findPass(git, "k", now, 3_600_000)).toBeUndefined();
    recordPass(git, "k", minutes(5));
    recordPass(git, "other", minutes(1));
    expect(findPass(git, "k", now, 3_600_000)).toBe(5);
    expect(findPass(git, "k", minutes(10), 3_600_000)).toBeUndefined();
  });

  it("keeps the newest passes only, and does nothing outside a repository", () => {
    const { dir, git } = repo();
    using _ = dir;
    const file = join(dir.path, ".git", PASSES_FILE);
    // One pass written for real gives the line format. Every recordPass spawns git, and one per line
    // takes longer than the test timeout on a loaded machine.
    recordPass(git, "k0", now);
    const first = readFileSync(file, "utf8");
    const line = (i: number) => first.replace(/^k0 /, `k${i} `);
    writeFileSync(file, Array.from({ length: PASSES_KEPT + 4 }, (_, i) => line(i)).join(""));
    recordPass(git, `k${PASSES_KEPT + 4}`, now);
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(PASSES_KEPT);
    expect(lines[0]).toStartWith("k5 ");
    expect(lines.at(-1)).toStartWith(`k${PASSES_KEPT + 4} `);
    using outside = tmpDir();
    const none = gitIn(outside.path);
    recordPass(none, "k", now);
    expect(findPass(none, "k", now, 1)).toBeUndefined();
  });
});
