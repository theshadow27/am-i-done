import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  findPass,
  gitIn,
  nodeModulesFingerprint,
  PASSES_FILE,
  PASSES_KEPT,
  recordPass,
  stateKey,
  worktreeTree,
} from "./cache.ts";
import { tempDir } from "./testing.ts";

function repo() {
  const dir = tempDir();
  const git = gitIn(dir.path);
  git.run(["init", "-q"]);
  writeFileSync(join(dir.path, "a.ts"), "1");
  return { dir, git };
}

const input = { context: "sh", mode: "default", env: { A: "1", PWD: "/x" }, today: "2026-06-15" };

describe("worktreeTree", () => {
  it("covers untracked files without touching the real index", () => {
    const { dir, git } = repo();
    using _ = dir;
    const before = worktreeTree(git);
    writeFileSync(join(dir.path, "b.ts"), "2");
    expect(worktreeTree(git)).not.toBe(before);
    expect(git.run(["status", "--porcelain"])).toBe("?? a.ts\n?? b.ts");
    git.run(["add", "a.ts"]);
    expect(worktreeTree(git)).toMatch(/^[0-9a-f]{40}$/);
  });

  it("is undefined outside a repository, or when git cannot add", () => {
    using dir = tempDir();
    expect(worktreeTree(gitIn(dir.path))).toBeUndefined();
    expect(
      worktreeTree({ run: (args) => (args[0] === "rev-parse" ? join(dir.path, "index") : undefined) }),
    ).toBeUndefined();
  });
});

describe("nodeModulesFingerprint", () => {
  it("changes with installs and links, and says when there is nothing installed", () => {
    using dir = tempDir();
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

  it("is undefined when the tree cannot be read", () => {
    using dir = tempDir();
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
    for (let i = 0; i < PASSES_KEPT + 5; i++) recordPass(git, `k${i}`, now);
    const lines = readFileSync(join(dir.path, ".git", PASSES_FILE), "utf8")
      .trimEnd()
      .split("\n");
    expect(lines).toHaveLength(PASSES_KEPT);
    expect(lines[0]).toStartWith("k5 ");
    using outside = tempDir();
    const none = gitIn(outside.path);
    recordPass(none, "k", now);
    expect(findPass(none, "k", now, 1)).toBeUndefined();
  });
});
