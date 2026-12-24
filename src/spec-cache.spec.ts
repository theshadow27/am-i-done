import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { sha } from "./fingerprint.js";
import { PLAIN } from "./log.js";
import { REACT_ACT } from "./output-guard.js";
import { runStages } from "./runner.js";
import { measuresCoverage, planSpecs, preloads, specHashes } from "./spec-cache.js";
import test from "./stages/builtin/test.stage.js";
import { BUILTIN_DIR } from "./stages/load.js";
import { recordingLogger } from "./testing.js";
import { tmpDir } from "./tmp.js";
import type { StageOptions } from "./types.js";

/** A project, `below` a directory of its own; a `null` file is left out. */
function project(files: Record<string, string | null>, below = "") {
  const tmp = tmpDir("specs-");
  const dir = { path: join(tmp.path, below), [Symbol.dispose]: () => tmp[Symbol.dispose]() };
  const all = {
    "package.json": '{ "name": "p" }',
    "done.toml": "[cache]\nspecs = true\n",
    "src/a.ts": "export const a = 1;\n",
    "src/a.spec.ts":
      'import { expect, it } from "bun:test";\nimport { a } from "./a";\nit("a", () => expect(a).toBe(1));\n',
    "src/b.spec.ts": 'import { it } from "bun:test";\nit("b", () => {});\n',
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    if (content === null) continue;
    mkdirSync(join(dir.path, path, ".."), { recursive: true });
    writeFileSync(join(dir.path, path), content);
  }
  return dir;
}

const env = { PATH: process.env["PATH"] };

describe("preloads", () => {
  it("reads bunfig.toml's, as a string or a list", () => {
    using none = project({});
    expect(preloads(none.path)).toEqual([]);
    using one = project({ "bunfig.toml": '[test]\npreload = "./setup.ts"\n' });
    expect(preloads(one.path)).toEqual(["./setup.ts"]);
    using many = project({ "bunfig.toml": '[test]\npreload = ["./a/s.ts", "am-i-done/tmp/preload", 3]\n' });
    expect(preloads(many.path)).toEqual(["./a/s.ts", "am-i-done/tmp/preload"]);
  });
});

describe("measuresCoverage", () => {
  it("sees coverage turned on, or a threshold set, in bunfig.toml", () => {
    using none = project({ "bunfig.toml": "[test]\n" });
    using on = project({ "bunfig.toml": "[test]\ncoverage = true\n" });
    using threshold = project({ "bunfig.toml": "[test]\ncoverageThreshold = 0.9\n" });
    expect([none, on, threshold].map((d) => measuresCoverage(d.path))).toEqual([false, true, true]);
  });
});

describe("specHashes", () => {
  it("sees every edit to what a spec loads, or has no hash for it, and leaves the other specs alone", () => {
    using outside = tmpDir();
    writeFileSync(join(outside.path, "o.ts"), "1;\n");
    using dir = project(
      {
        ".gitignore": "gen/\nnode_modules/\n.am-i-done/\n",
        "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./lib/*"], "#gen/*": ["./gen/*"] } } }',
        "packages/w/package.json": '{ "name": "@w/w", "exports": { "import": "./i.ts", "require": "./r.ts" } }',
      },
      "repository",
    );
    const at = (path: string) => join(dir.path, path);
    type Outcome = "seen" | "always run" | "installed";
    /** What the spec imports, the file behind it, and what an edit there does to the spec's hash. */
    const cases: Array<[imported: string, file: string, outcome: Outcome]> = [
      ['import "../gen/g";', "gen/g.ts", "always run"],
      ['import "../inner/i";', "inner/i.ts", "always run"],
      ['import "../sub/s";', "sub/s.ts", "always run"],
      ['import "./to-gen/g";', "gen/g.ts", "always run"],
      ['import "./to-inner/i";', "inner/i.ts", "always run"],
      ['import "./to-sub/s";', "sub/s.ts", "always run"],
      ['import "./to-outside/o";', join(outside.path, "o.ts"), "always run"],
      ['import "./to-lib/linked";', "lib/linked.ts", "seen"],
      ['import "./to-file";', "lib/file.ts", "seen"],
      ['import "dep";', "node_modules/dep/index.ts", "installed"],
      ['import "../node_modules/near/index";', "node_modules/near/index.ts", "always run"],
      // Above the repository, where no lockfile the cache reads stands for it.
      ['import "above";', join(dir.path, "../node_modules/above/index.ts"), "always run"],
      // Another project's node_modules, reached by a path, by an alias, and as a borrowed install.
      ['import "./to-vendor/n";', join(outside.path, "node_modules/pkg/n.ts"), "always run"],
      ['import "@/to-vendor/n";', join(outside.path, "node_modules/pkg/n.ts"), "always run"],
      ['import "../borrowing/b";', join(outside.path, "node_modules/lent/index.ts"), "installed"],
      ['import "@w/w";', "packages/w/i.ts", "seen"],
      ['require("@w/w");', "packages/w/r.ts", "seen"],
      ['import "ignored-link/g";', "gen/g.ts", "always run"],
      ['import "@/aliased";', "lib/aliased.ts", "seen"],
      ['import "#gen/g";', "gen/g.ts", "always run"],
      [`import ${JSON.stringify(at("lib/absolute.ts"))};`, "lib/absolute.ts", "seen"],
      [`import ${JSON.stringify(at("gen/g.ts"))};`, "gen/g.ts", "always run"],
      ['await import("../lib/dynamic?fresh");', "lib/dynamic.ts", "seen"],
      ['await import("../gen/g");', "gen/g.ts", "always run"],
      ['import "../lib/indirect";', "gen/g.ts", "always run"],
      ['import "../lib/data.json"; import "node:fs"; import "bun:test";', "lib/data.json", "seen"],
      // What Bun loads through these, nobody here has read: JSX in a `.js` file stops the scanner.
      ['import "../lib/jsx.js";', "lib/hidden.ts", "always run"],
      ['import "../lib/page.html";', "lib/hidden.ts", "always run"],
      ['import "./gone";', "lib/hidden.ts", "always run"],
    ];
    const put = (path: string, text: string) => {
      mkdirSync(join(isAbsolute(path) ? path : at(path), ".."), { recursive: true });
      writeFileSync(isAbsolute(path) ? path : at(path), text);
    };
    const git = (cwd: string, ...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: at(cwd), env });
    for (const [, file] of cases) put(file, "1;\n");
    put("lib/indirect.ts", 'import "../gen/g";\n');
    put("lib/jsx.js", 'import "./hidden"; export default <a />;\n');
    put("lib/page.html", '<script src="./hidden.ts"></script>\n');
    put("node_modules/dep/package.json", '{ "name": "dep", "main": "index.ts" }');
    put("borrowing/b.ts", 'import "lent";\n');
    mkdirSync(at("node_modules/@w"));
    for (const [target, link] of [
      ["../../packages/w", "node_modules/@w/w"],
      ["../gen", "node_modules/ignored-link"],
      ["../lib", "src/to-lib"],
      ["../lib/file.ts", "src/to-file.ts"],
      ["../gen", "src/to-gen"],
      ["../inner", "src/to-inner"],
      ["../sub", "src/to-sub"],
      [outside.path, "src/to-outside"],
      [join(outside.path, "node_modules/pkg"), "src/to-vendor"],
      [join(outside.path, "node_modules/pkg"), "lib/to-vendor"],
      [join(outside.path, "node_modules"), "borrowing/node_modules"],
    ] as const)
      symlinkSync(target, at(link));
    const specOf = (i: number) => `src/case-${i}.spec.ts`;
    for (const [i, [imported]] of cases.entries()) put(specOf(i), `${imported}\n`);
    for (const inner of ["inner", "sub"]) {
      git(inner, "init", "-q");
      git(inner, "add", ".");
      git(inner, "commit", "-qm", "x");
    }
    git(".", "init", "-q");
    git(".", "add", "sub");

    const hashes = () => specHashes(dir.path, env);
    let before = hashes();
    expect(hashes()).toEqual(before);
    // The files no spec may be vouched for change together: that is one read, and touches no other spec.
    const unseen = cases.filter(([, , outcome]) => outcome === "always run");
    for (const [, file] of unseen) put(file, "2;\n");
    const all = cases.map((_, i) => specOf(i));
    const vouched = all.filter((_, i) => cases[i]?.[2] !== "always run");
    for (const read of [before, hashes()]) expect(all.filter((spec) => read.has(spec))).toEqual(vouched);
    expect(hashes()).toEqual(before);
    for (const [imported, file, outcome] of cases.filter((c) => !unseen.includes(c))) {
      put(file, "3;\n");
      const after = hashes();
      // A package that has one file for `import` and one for `require` counts with both.
      const source = (path: string) => path.replace(/^packages\/w\/.*/, "@w/w");
      const loading = all.filter((_, i) => source(cases[i]?.[1] ?? "") === source(file));
      const changed = [...after.keys()].filter((spec) => after.get(spec) !== before.get(spec));
      expect([imported, changed.sort()]).toEqual([imported, outcome === "seen" ? loading.sort() : []]);
      before = after;
    }

    // A preload is an input of every spec, so one that cannot be seen leaves none with a hash.
    put("bunfig.toml", '[test]\npreload = ["@w/w"]\n');
    before = hashes();
    put("packages/w/i.ts", "2;\n");
    const after = hashes();
    expect([...after.keys()]).toEqual(vouched.concat("src/a.spec.ts", "src/b.spec.ts").sort());
    for (const [spec, hash] of after) expect([spec, hash]).not.toEqual([spec, before.get(spec)]);
    put("bunfig.toml", '[test]\npreload = ["./gen/g.ts"]\n');
    expect(hashes().size).toBe(0);
  });

  it("does not take a scan an older version wrote for a file without imports", () => {
    const js = 'import "./gone";\nexport default <a />;\n';
    using dir = project({ "src/a.ts": null, "src/a.js": js });
    const files = { "src/a.js": { hash: sha(js), imports: [] } };
    mkdirSync(join(dir.path, ".am-i-done"));
    writeFileSync(
      join(dir.path, ".am-i-done/import-graph.json"),
      JSON.stringify({ version: 5, bun: Bun.version, files }),
    );
    for (const _ of [1, 2]) expect([...specHashes(dir.path, env).keys()]).toEqual(["src/b.spec.ts"]);
  });

  it("below the repository's top, shares the lockfile above, and has no hash for what lies beside", () => {
    using dir = project({
      "bun.lock": "1",
      "tsconfig.base.json": "{}",
      "lib/b.ts": "1;\n",
      "packages/app/src/a.spec.ts": 'import "./own";\n',
      "packages/app/src/own.ts": "1;\n",
      "packages/app/src/beside.spec.ts": 'import "../../../lib/b";\n',
      "packages/app/src/sibling.spec.ts": 'import "@example/lib";\n',
      "packages/lib/package.json": '{ "name": "@example/lib", "main": "index.ts" }',
      "packages/lib/index.ts": "1;\n",
      ".gitignore": "node_modules/\n",
    });
    mkdirSync(join(dir.path, "node_modules/@example"), { recursive: true });
    symlinkSync("../../packages/lib", join(dir.path, "node_modules/@example/lib"));
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir.path, env });
    git("init", "-q");
    const hashes = () => specHashes(join(dir.path, "packages/app"), env);
    const before = hashes();
    expect([...before.keys()]).toEqual(["src/a.spec.ts"]);
    writeFileSync(join(dir.path, "lib/b.ts"), "2;\n");
    git("add", ".");
    git("commit", "-qm", "x");
    expect(hashes()).toEqual(before);
    const seen = ["bun.lock", "tsconfig.base.json"].map((name) => {
      writeFileSync(join(dir.path, name), "2");
      return hashes().get("src/a.spec.ts");
    });
    expect(new Set([before.get("src/a.spec.ts"), ...seen]).size).toBe(3);
  });

  it("shares every tsconfig of the project and what one extends, through any chain and from a package", () => {
    const inputs = {
      "tsconfig.json": '{ "extends": ["./config/base", "@example/config/strict.json"], } // as TypeScript reads it',
      "config/base.json": '{ "extends": "./deep.json" }',
      "config/deep.json": '{ "extends": "../tsconfig.json" }',
      "node_modules/@example/config/strict.json": "{}",
      "src/tsconfig.json": "not JSON",
    };
    using dir = project({ ...inputs, "config/other.json": "{}" });
    const hash = () => specHashes(dir.path, env).get("src/a.spec.ts");
    const edit = (path: string) => writeFileSync(join(dir.path, path), `${readFileSync(join(dir.path, path))} `);
    let before = hash();
    expect(before).toBeDefined();
    edit("config/other.json");
    expect(hash()).toBe(before);
    for (const path of Object.keys(inputs)) {
      edit(path);
      const after = hash();
      expect([path, after]).not.toEqual([path, before]);
      before = after;
    }
  });

  it("changes a spec's hash when anything it imports changes, and every spec's when shared inputs do", () => {
    using dir = project({
      "bunfig.toml": '[test]\npreload = ["./setup.ts"]\n',
      "setup.ts": 'import "./src/lib";\n',
      "src/lib.ts": "",
    });
    const before = specHashes(dir.path, env);
    expect([...before.keys()]).toEqual(["src/a.spec.ts", "src/b.spec.ts"]);
    writeFileSync(join(dir.path, "src/a.ts"), "export const a = 2;\n");
    const afterImport = specHashes(dir.path, env);
    expect(afterImport.get("src/a.spec.ts")).not.toBe(before.get("src/a.spec.ts"));
    expect(afterImport.get("src/b.spec.ts")).toBe(before.get("src/b.spec.ts"));
    writeFileSync(join(dir.path, "src/lib.ts"), "export {};\n");
    const afterPreload = specHashes(dir.path, env);
    expect(afterPreload.get("src/b.spec.ts")).not.toBe(afterImport.get("src/b.spec.ts"));
    expect(specHashes(dir.path, { ...env, X: "1", PWD: "/" }).get("src/b.spec.ts")).not.toBe(
      afterPreload.get("src/b.spec.ts"),
    );
    expect(specHashes(dir.path, { ...env, PWD: "/" }).get("src/b.spec.ts")).toBe(afterPreload.get("src/b.spec.ts"));
  });

  it("covers imported data and every root .env file", () => {
    using dir = project({
      "src/data.json": '{ "n": 1 }',
      "src/a.spec.ts":
        'import { expect, it } from "bun:test";\nimport data from "./data.json";\nit("a", () => expect(data.n).toBe(1));\n',
    });
    const before = specHashes(dir.path, env);
    writeFileSync(join(dir.path, "src/data.json"), '{ "n": 2 }');
    const afterData = specHashes(dir.path, env);
    expect(afterData.get("src/a.spec.ts")).not.toBe(before.get("src/a.spec.ts"));
    expect(afterData.get("src/b.spec.ts")).toBe(before.get("src/b.spec.ts"));
    writeFileSync(join(dir.path, ".env.test"), "N=1\n");
    expect(specHashes(dir.path, env).get("src/b.spec.ts")).not.toBe(afterData.get("src/b.spec.ts"));
  });
});

describe("planSpecs", () => {
  it("is stale until recorded, then fresh until changed", () => {
    using dir = project({});
    const first = planSpecs(dir.path, ".am-i-done", env);
    expect([first.stale, first.fresh]).toEqual([["src/a.spec.ts", "src/b.spec.ts"], []]);
    first.recordPass();
    expect(planSpecs(dir.path, ".am-i-done", env).stale).toEqual([]);
    writeFileSync(join(dir.path, "src/a.ts"), "export const a = 1; // changed\n");
    expect(planSpecs(dir.path, ".am-i-done", env).stale).toEqual(["src/a.spec.ts"]);
  });
});

describe("planSpecs, given a file of passes that is none", () => {
  it.each(["", '{ "src/a.spec.ts": "', "null", "[1]", '"text"', '{ "src/a.spec.ts": 1 }'])(
    "runs every spec: %s",
    (text) => {
      using dir = project({ ".am-i-done/spec-cache.json": text });
      const plan = planSpecs(dir.path, ".am-i-done", env);
      expect(plan.fresh).toEqual([]);
      plan.recordPass();
      expect(planSpecs(dir.path, ".am-i-done", env).stale).toEqual([]);
    },
  );
});

describe("the test stage", () => {
  const run = (root: string, over: Partial<StageOptions> = {}) =>
    test.command({
      root,
      args: [],
      env,
      context: "sh",
      signal: new AbortController().signal,
      failOnOutput: REACT_ACT,
      ...over,
    } as StageOptions);

  it("runs only the specs whose inputs changed since they passed", async () => {
    using dir = project({});
    expect((await run(dir.path)).output).toContain("ran 2 changed spec(s); 0 unchanged");
    expect(await run(dir.path)).toEqual({ success: true, output: "all 2 spec(s) unchanged since they passed" });
    writeFileSync(join(dir.path, "src/a.ts"), "export const a = 1; // changed\n");
    const third = await run(dir.path);
    expect(third.output).toContain("ran 1 changed spec(s); 1 unchanged");
    expect(third.output).toContain("a.spec.ts");
    expect(third.output).not.toContain("b.spec.ts");
  });

  it("runs everything in CI, with arguments of its own, under coverage, or with the cache off", async () => {
    using dir = project({});
    expect((await run(dir.path, { context: "ci" })).output).toEndWith("spec cache never used in CI");
    expect((await run(dir.path, { args: ["--bail"] })).output).toEndWith(
      "spec cache off for a run with arguments of its own",
    );
    using covered = project({ "bunfig.toml": "[test]\ncoverageThreshold = 0.1\n" });
    expect((await run(covered.path)).output).toEndWith(
      "spec cache off: bunfig.toml measures coverage, which needs every spec",
    );
    using off = project({ "done.toml": "" });
    const plain = await run(off.path);
    expect(plain.output).toContain("2 pass");
    expect(plain.output).not.toContain("spec cache");
  });

  it("runs a spec git ignores every time, as bun test would", async () => {
    using dir = project({
      ".gitignore": "ignored/\n.am-i-done/\n",
      "ignored/i.spec.ts": 'import { expect, it } from "bun:test";\nit("i", () => expect(1).toBe(2));\n',
    });
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir.path, env });
    expect(await run(dir.path)).toMatchObject({ success: false, error: "exit code 1" });
    planSpecs(dir.path, ".am-i-done", env).recordPass();
    const { stale, fresh } = planSpecs(dir.path, ".am-i-done", env);
    expect({ stale, fresh }).toEqual({ stale: ["ignored/i.spec.ts"], fresh: ["src/a.spec.ts", "src/b.spec.ts"] });
  });

  it("says so when a preload it cannot follow makes it run every spec every time", async () => {
    using outside = tmpDir();
    writeFileSync(join(outside.path, "o.ts"), "");
    const setup = `import ${JSON.stringify(join(outside.path, "o.ts"))};\n`;
    using dir = project({
      "bunfig.toml": '[test]\npreload = ["./own.ts", "./setup.ts"]\n',
      "own.ts": "",
      "setup.ts": setup,
    });
    for (const _ of [1, 2]) {
      const { success, output } = await run(dir.path);
      expect(success).toBe(true);
      expect(output).toContain("ran 2 changed spec(s); 0 unchanged");
      expect(output).toContain('spec cache of no use: it cannot tell when the test preload "./setup.ts" changes');
    }
    writeFileSync(join(dir.path, "setup.ts"), "");
    expect((await run(dir.path)).output).not.toContain("of no use");
  });

  it("sits out a suite with a spec Bun would ignore by name", async () => {
    using dir = project({ "src/loud.spec.TS": 'import { it } from "bun:test";\nit("loud", () => {});\n' });
    const { output } = await run(dir.path);
    expect(output).toContain("across 3 files.");
    expect(output).toContain("spec cache off: Bun runs src/loud.spec.TS only in a run of every spec");
  });

  it("fails, and remembers nothing, when Bun passes over a spec it was given", async () => {
    using dir = project({ "src/b.spec.ts": "process.exit(0);\n" });
    for (const _ of [1, 2])
      expect(await run(dir.path)).toMatchObject({
        success: false,
        error: expect.stringMatching(/^bun test ran an unknown number of the 2 spec files it was given/),
      });
  });

  it("fails when there are no specs at all", async () => {
    using dir = project({ "src/a.spec.ts": null, "src/b.spec.ts": null });
    expect(await run(dir.path)).toEqual({ success: false, error: "no specs found" });
  });

  it("under the runner, does not remember a pass its output rules fail", async () => {
    using dir = project({
      "src/b.spec.ts":
        'import { it } from "bun:test";\nit("b", () => console.error("Warning: not wrapped in act(...)"));\n',
    });
    const stage = { stage: test, deps: [], module: join(BUILTIN_DIR, "test.stage.ts") };
    const options = {
      root: dir.path,
      mode: "default",
      context: "sh" as const,
      env,
      verbose: false,
      failFast: true,
      cores: 1,
      rerun: "off" as const,
      stageTimeoutMs: 0,
      deadlineMs: 0,
      log: recordingLogger(),
      progress: () => {},
      style: PLAIN,
      today: "2026-06-15",
      invocation: "am-i-done",
    };
    for (const _ of [1, 2])
      expect((await runStages([stage], options)).outcomes[0]).toMatchObject({
        status: "fail",
        reason: expect.stringContaining("act("),
      });
    expect(planSpecs(dir.path, ".am-i-done", env).stale).toEqual(["src/a.spec.ts", "src/b.spec.ts"]);
  });

  it("records nothing when a spec fails", async () => {
    using dir = project({
      "src/b.spec.ts": 'import { expect, it } from "bun:test";\nit("b", () => expect(1).toBe(2));\n',
    });
    const failed = await run(dir.path);
    expect(failed).toMatchObject({ success: false, error: "exit code 1" });
    expect(planSpecs(dir.path, ".am-i-done", env).stale).toHaveLength(2);
  });
});
