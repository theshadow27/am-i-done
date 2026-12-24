import { describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  findPass,
  nodeModulesFingerprint,
  PASSES_FILE,
  PASSES_KEPT,
  recordPass,
  stateKey,
  worktreeState,
} from "./cache.js";
import { type Git, gitIn } from "./fingerprint.js";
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
    const seen = [worktreeState(git)];
    writeFileSync(join(dir.path, "b.ts"), "x".repeat(100_000));
    seen.push(worktreeState(git));
    writeFileSync(join(dir.path, "b.ts"), "y".repeat(100_000));
    seen.push(worktreeState(git));
    writeFileSync(join(dir.path, "a.ts"), "2");
    seen.push(worktreeState(git));
    rmSync(join(dir.path, "a.ts"));
    seen.push(worktreeState(git));
    expect(new Set(seen).size).toBe(5);
    expect(objects(dir.path)).toBe(stored);
    expect(git.run(["diff", "--cached", "--name-only"])).toBe("");
  });

  it("looks inside a changed submodule, also where git is told to ignore it", () => {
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
    git.run(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "sub"]);
    const before = worktreeState(git);
    writeFileSync(join(sub, "s.ts"), "2");
    const changed = worktreeState(git);
    expect(changed).not.toBe(before);
    writeFileSync(join(dir.path, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n');
    for (const setting of ["diff.ignoreSubmodules", "submodule.sub.ignore"]) {
      git.run(["config", setting, "all"]);
      expect(git.run(["status", "--porcelain", "sub"])).toBe("");
      const states = ["3", "4"].map((text) => {
        writeFileSync(join(sub, "s.ts"), text);
        return worktreeState(git);
      });
      expect([setting, new Set(states).size]).toEqual([setting, 2]);
      git.run(["config", "--unset", setting]);
    }
    // Without its own .git, git in there would answer for the repository around it, without end.
    rmSync(join(sub, ".git"), { recursive: true });
    git.run(["update-index", "--cacheinfo", `160000,${"1".repeat(40)},sub`]);
    expect(worktreeState(git)).toBeDefined();
    mkdirSync(join(sub, ".git"));
    expect(worktreeState(git)).toBeUndefined();
  });

  it("reads past an untracked link to a directory or to itself, and a repository inside this one", () => {
    const { dir, git } = repo();
    using _ = dir;
    mkdirSync(join(dir.path, "nested"));
    gitIn(join(dir.path, "nested")).run(["init", "-q"]);
    writeFileSync(join(dir.path, "nested", "a.ts"), "1");
    symlinkSync("loop", join(dir.path, "loop"));
    symlinkSync("nested", join(dir.path, "link"));
    const before = worktreeState(git);
    rmSync(join(dir.path, "link"));
    symlinkSync(".git", join(dir.path, "link"));
    const relinked = worktreeState(git);
    writeFileSync(join(dir.path, "nested", "a.ts"), "2");
    expect(new Set([undefined, before, relinked, worktreeState(git)]).size).toBe(4);
  });

  it("is undefined outside a repository", () => {
    using dir = tmpDir();
    expect(worktreeState(gitIn(dir.path))).toBeUndefined();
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

  it("changes with a spec git does not see: ignored, or behind a link", () => {
    const { dir, git } = repo();
    using _ = dir;
    const write = (path: string, text: string) => writeFileSync(join(dir.path, path), text);
    write(".gitignore", "*.local.spec.ts\n*.out\n");
    write("linked.out", "1");
    symlinkSync("linked.out", join(dir.path, "link.spec.ts"));
    const key = () => stateKey(dir.path, git, input);
    const keys = [key()];
    write("a.local.spec.ts", "1");
    keys.push(key());
    write("a.local.spec.ts", "2");
    keys.push(key());
    write("linked.out", "2");
    keys.push(key());
    expect(new Set(keys).size).toBe(4);
    write("build.out", "1");
    expect(key()).toBe(keys.at(-1));
    // Bun fails on a spec it may not read, so the state must be readable for that run to happen.
    chmodSync(join(dir.path, "a.local.spec.ts"), 0);
    expect(key()).toBeDefined();
  });

  it("sees a linked file change, and gives up on a linked directory git knows nothing of", () => {
    const { dir, git } = repo();
    using _ = dir;
    using outside = tmpDir();
    writeFileSync(join(outside.path, "data.json"), "1");
    mkdirSync(join(dir.path, "src"));
    writeFileSync(join(dir.path, ".gitignore"), "dist\n");
    const link = (target: string, name: string) => symlinkSync(target, join(dir.path, name));
    link(join(outside.path, "data.json"), "data.json");
    link("src", "inside");
    link("nowhere", "broken");
    // git lists it where .gitignore says `node_modules/`, which matches no link.
    link(outside.path, "node_modules");
    git.run(["add", "."]);
    const key = () => stateKey(dir.path, git, input);
    const before = key();
    expect(before).toBeDefined();
    writeFileSync(join(outside.path, "data.json"), "2");
    expect(key()).not.toBe(before);
    mkdirSync(join(dir.path, "dist"));
    for (const target of [outside.path, "dist"]) {
      link(target, "far");
      expect(key()).toBeUndefined();
      git.run(["add", "far"]);
      expect(key()).toBeUndefined();
      git.run(["rm", "-qf", "far"]);
      expect(key()).toBeDefined();
    }
  });

  it("counts what is staged anywhere in the repository for a project below its top", () => {
    const { dir, git } = repo();
    using _ = dir;
    const project = join(dir.path, "packages/app");
    mkdirSync(project, { recursive: true });
    const key = () => stateKey(project, gitIn(project), input);
    // Outside the project, and the same on disk each time.
    const staged = ["2", "3"].map((text) => {
      writeFileSync(join(dir.path, "a.ts"), text);
      git.run(["add", "a.ts"]);
      writeFileSync(join(dir.path, "a.ts"), "1");
      return key();
    });
    expect(new Set([undefined, ...staged]).size).toBe(3);
  });

  it("has no state with a package linked from where git sees no edit, in any node_modules of the workspace", () => {
    using elsewhere = tmpDir();
    const { dir, git } = repo();
    using _ = dir;
    const at = (path: string) => join(dir.path, path);
    const put = (path: string, text = "1") => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    put(at(".gitignore"), "node_modules\ngen\n");
    for (const name of ["app", "lib", "new"]) put(at(`packages/${name}/package.json`));
    for (const name of ["pkg/i.ts", "store/node_modules/pkg/i.ts"]) put(join(elsewhere.path, name));
    put(at("gen/i.ts"));
    git.run(["add", ".", ":!packages/new"]);
    const app = at("packages/app");
    const key = () => stateKey(app, gitIn(app), input);
    const link = (where: string, name: string, target: string) => {
      const path = at(join(where, "node_modules", name));
      mkdirSync(dirname(path), { recursive: true });
      symlinkSync(target, path);
      return path;
    };
    const states = [key()];
    // What is installed, what git reports itself, and nothing.
    for (const [name, target] of Object.entries({
      ...{ store: join(elsewhere.path, "store/node_modules/pkg"), gone: join(elsewhere.path, "gone") },
      ...{ lib: at("packages/lib"), "@example/untracked": at("packages/new"), directory: at("packages") },
    }))
      link("packages/lib", name, target);
    // An install in a directory that is neither a package of the workspace nor above the project.
    link("other", "pkg", join(elsewhere.path, "pkg"));
    states.push(key());
    expect(new Set([undefined, ...states]).size).toBe(3);
    for (const [where, name, target] of [
      ["", "pkg", join(elsewhere.path, "pkg")],
      ["packages/app", "@example/pkg", join(elsewhere.path, "pkg")],
      ["packages/lib", "pkg", at("gen")],
      ["packages/lib", "file.ts", join(elsewhere.path, "pkg/i.ts")],
    ] as const) {
      const path = link(where, name, target);
      expect([path, key()]).toEqual([path, undefined]);
      rmSync(path);
    }
    expect(key()).toBeDefined();
  });

  it("sees an install above the repository change, and has no state with a package linked there", () => {
    using dir = tmpDir();
    const top = join(dir.path, "deep/repository");
    mkdirSync(top, { recursive: true });
    gitIn(top).run(["init", "-q"]);
    const key = () => stateKey(top, gitIn(top), input);
    const states = [key()];
    mkdirSync(join(dir.path, "node_modules/pkg"), { recursive: true });
    states.push(key());
    writeFileSync(join(dir.path, "bun.lock"), "1");
    states.push(key());
    expect(new Set([undefined, ...states]).size).toBe(4);
    symlinkSync(join(dir.path, "deep"), join(dir.path, "node_modules/linked"));
    expect(key()).toBeUndefined();
  });

  it("sees a file in the place of a submodule, and has no state for files in one that is not checked out", () => {
    const { dir, git } = repo();
    using _ = dir;
    const sub = join(dir.path, "sub");
    mkdirSync(sub);
    const commit = ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "x"];
    gitIn(sub).run(["init", "-q"]);
    gitIn(sub).run(commit);
    git.run(["add", "."]);
    git.run(commit);
    const key = () => stateKey(dir.path, git, input);
    const file = (text: string) => {
      writeFileSync(sub, text);
      return key();
    };
    const states = [key()];
    rmSync(sub, { recursive: true });
    states.push(key(), file("1"), file("2"));
    rmSync(sub);
    mkdirSync(sub);
    states.push(key());
    expect(new Set([undefined, ...states]).size).toBe(6);
    writeFileSync(join(sub, "a.ts"), "1");
    expect(key()).toBeUndefined();
  });

  it("tells projects of one repository apart, and sees an install above one", () => {
    const { dir, git } = repo();
    using _ = dir;
    const at = (name: string) => {
      const path = join(dir.path, name);
      mkdirSync(path, { recursive: true });
      return () => stateKey(path, gitIn(path), input);
    };
    const [a, b] = [at("packages/a"), at("packages/b")];
    const before = a();
    expect(new Set([before, b(), stateKey(dir.path, git, input)]).size).toBe(3);
    mkdirSync(join(dir.path, "node_modules/dep"), { recursive: true });
    expect(a()).not.toBe(before);
  });

  it("is undefined for a project the repository around it ignores", () => {
    const { dir } = repo();
    using _ = dir;
    writeFileSync(join(dir.path, ".gitignore"), "scratch/\n");
    const path = join(dir.path, "scratch/project");
    mkdirSync(path, { recursive: true });
    expect(stateKey(path, gitIn(path), input)).toBeUndefined();
  });

  it("is undefined when git cannot list the files, whose links then go unchecked", () => {
    const { dir, git } = repo();
    using _ = dir;
    const failing: Git = { run: (args, env) => (args.includes("ls-files") ? undefined : git.run(args, env)) };
    expect([stateKey(dir.path, git, input), stateKey(dir.path, failing, input)]).toEqual([
      expect.any(String),
      undefined,
    ]);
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
