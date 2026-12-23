import { describe, expect, it } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { PLAIN } from "./log.js";
import { REACT_ACT } from "./output-guard.js";
import { runStages } from "./runner.js";
import { localPreloads, measuresCoverage, planSpecs, specHashes } from "./spec-cache.js";
import test from "./stages/builtin/test.stage.js";
import { BUILTIN_DIR } from "./stages/load.js";
import { recordingLogger } from "./testing.js";
import { tmpDir } from "./tmp.js";
import type { StageOptions } from "./types.js";

/** A project; a `null` file is left out. */
function project(files: Record<string, string | null>) {
  const dir = tmpDir("specs-");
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

describe("localPreloads", () => {
  it("reads project-local preloads from bunfig.toml, as a string or a list", () => {
    using none = project({});
    expect(localPreloads(none.path)).toEqual([]);
    using one = project({ "bunfig.toml": '[test]\npreload = "./setup.ts"\n' });
    expect(localPreloads(one.path)).toEqual(["setup.ts"]);
    using many = project({ "bunfig.toml": '[test]\npreload = ["./a/s.ts", "am-i-done/tmp/preload", 3]\n' });
    expect(localPreloads(many.path)).toEqual(["a/s.ts"]);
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
  it("counts what lies beside a project below the repository's top", () => {
    using dir = project({ "packages/app/src/a.spec.ts": 'import "../../lib/b";\n', "packages/lib/b.ts": "1;\n" });
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir.path });
    const root = join(dir.path, "packages/app");
    const hash = () => specHashes(root, env).get("src/a.spec.ts");
    const before = hash();
    writeFileSync(join(root, "src/other.ts"), "1;\n");
    expect(hash()).toBe(before);
    writeFileSync(join(dir.path, "packages/lib/b.ts"), "2;\n");
    expect(hash()).not.toBe(before);
    // A repository beside it that git cannot read: no two states are the same.
    Bun.spawnSync(["git", "init", "-q", "inner"], { cwd: dir.path });
    writeFileSync(join(dir.path, "inner/.git/config"), "[broken");
    expect(hash()).not.toBe(hash());
  });

  it("counts what an import through a link leads to, and vouches for no spec where git cannot see it", () => {
    using dir = project({ "packages/app/src/a.spec.ts": 'import "../../vendor/b";\n', "lib/b.ts": "1;\n" });
    using outside = tmpDir();
    writeFileSync(join(outside.path, "b.ts"), "1;\n");
    const link = (target: string, path: string) => symlinkSync(target, join(dir.path, path));
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir.path });
    link("../lib", "src/inside");
    const top = () => specHashes(dir.path, env).get("src/a.spec.ts");
    const below = () => specHashes(join(dir.path, "packages/app"), env).get("src/a.spec.ts");
    for (const hash of [top, below]) {
      const before = hash();
      expect(hash()).toBe(before);
      writeFileSync(join(dir.path, "lib/b.ts"), `${before};\n`);
      expect(hash()).not.toBe(before);
    }
    link(outside.path, "packages/vendor");
    for (const hash of [top, below]) {
      const before = hash();
      writeFileSync(join(outside.path, "b.ts"), `${before};\n`);
      expect(hash()).not.toBe(before);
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
