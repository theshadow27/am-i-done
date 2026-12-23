import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { REACT_ACT } from "../output-guard.js";
import { planSpecs } from "../spec-cache.js";
import { tmpDir } from "../tmp.js";
import type { StageOptions, StageResult } from "../types.js";
import e2e from "./classes/e2e.stage.js";
import integration from "./classes/integration.stage.js";
import unit from "./classes/unit.stage.js";

const env = { PATH: process.env["PATH"] };
const spec = (body: string, imports = "") =>
  `import { expect, test } from "bun:test";\n${imports}\ntest("t", async () => {\n  ${body}\n});\n`;
const PASS = spec("expect(1).toBe(1);");
const FAIL = spec("expect(1).toBe(2);");

const TOML = '[tests]\nunit.files = ["src/**"]\nintegration.files = ["it/**"]\ne2e.files = ["e2e/**"]\n';

function project(files: Record<string, string> = {}) {
  const dir = tmpDir("class-run-");
  const all = {
    "done.toml": TOML,
    "src/a.spec.ts": PASS,
    "it/b.spec.ts": PASS,
    "e2e/c.spec.ts": PASS,
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(join(dir.path, path, ".."), { recursive: true });
    writeFileSync(join(dir.path, path), content);
  }
  return dir;
}

const run = (stage: { command: (o: StageOptions) => Promise<StageResult> }, root: string, over = {}) =>
  stage.command({
    root,
    args: [],
    env,
    context: "sh",
    signal: new AbortController().signal,
    failOnOutput: REACT_ACT,
    ...over,
  } as unknown as StageOptions);

describe("a test class's stage", () => {
  it.each([
    ["src/a.spec.ts", unit],
    ["it/b.spec.ts", integration],
    ["e2e/c.spec.ts", e2e],
  ])("runs %s alone", async (path, stage) => {
    using dir = project();
    const result = await run(stage, dir.path);
    expect(result).toMatchObject({ success: true });
    expect(result.warnings).toBeUndefined();
    expect(result.output).toContain(`${path}:`);
    expect(result.output).toContain("Ran 1 test across 1 file.");
  });

  it("fails on a spec no class claims, whichever class runs", async () => {
    using dir = project({ "lost/d.spec.ts": PASS });
    const result = await run(unit, dir.path);
    expect(result.success).toBe(false);
    expect(result.error).toStartWith("test classes in done.toml:\n  lost/d.spec.ts is in no test class");
  });

  it("runs a spec git ignores, as bun test does, and leaves alone a tracked one Bun does not find", async () => {
    using dir = project({
      ".gitignore": "ignored/\n.am-i-done/\n",
      ".hidden/h.spec.ts": FAIL,
      "ignored/i.spec.ts": FAIL,
      "src/x.spec.mtsx": FAIL,
      "done.toml": `[cache]\nspecs = true\n${TOML.replace("src/**", "{src,ignored}/**")}`,
    });
    for (const args of [
      ["init", "-q"],
      ["add", "-f", ".hidden"],
    ])
      Bun.spawnSync(["git", ...args], { cwd: dir.path, env });
    const failed = await run(unit, dir.path);
    expect(failed).toMatchObject({ success: false, error: "exit code 1" });
    expect(failed.output).toContain("ignored/i.spec.ts:");
    expect(failed.output).toContain("across 2 files.");
    writeFileSync(join(dir.path, "ignored/i.spec.ts"), PASS);
    expect(await run(unit, dir.path)).toMatchObject({ success: true });
    // The cache cannot vouch for what git ignores, so that spec runs every time.
    expect((await run(unit, dir.path)).output).toContain("ran 1 changed spec(s); 1 unchanged");
  });

  it("holds each test to the class's timeout", async () => {
    using dir = project({
      "done.toml": `${TOML}unit.test_timeout_ms = 30\n`,
      "src/a.spec.ts": spec("await Bun.sleep(2000);"),
    });
    const result = await run(unit, dir.path);
    expect(result).toMatchObject({ success: false, error: "exit code 1" });
    expect(result.output).toContain("timed out after 30ms");
  });

  it("fails when Bun runs fewer files than the class has", async () => {
    using dir = project({ "src/d.spec.ts": PASS });
    const result = await run(unit, dir.path, { args: ["--path-ignore-patterns=src/d.*"] });
    expect(result.success).toBe(false);
    expect(result.error).toContain("bun test ran 1 of the 2 spec files it was given");
    expect(result.error).toContain("  src/d.spec.ts");
  });

  it("does not take a run that never reported for a pass", async () => {
    using dir = project({ "src/a.spec.ts": spec("process.exit(0);") });
    const result = await run(unit, dir.path);
    expect(result.success).toBe(false);
    expect(result.error).toContain("ran an unknown number of the 1 spec files it was given");
  });
});

describe("the spec cache", () => {
  const CACHED = `[cache]\nspecs = true\n${TOML}`;

  it("remembers unit specs, apart from the whole suite's cache, and never the other classes", async () => {
    using dir = project({ "done.toml": CACHED });
    expect((await run(unit, dir.path)).output).toContain("ran 1 changed spec(s); 0 unchanged");
    expect((await run(unit, dir.path)).output).toBe("all 1 spec(s) unchanged since they passed");
    expect(planSpecs(dir.path, ".am-i-done", env).stale).toHaveLength(3);
    for (const _ of [1, 2]) expect((await run(integration, dir.path)).output).toContain("Ran 1 test");
  });

  it("sits out CI and a class that measures coverage", async () => {
    using dir = project({ "done.toml": CACHED });
    for (const _ of [1, 2]) expect((await run(unit, dir.path, { context: "ci" })).output).toContain("Ran 1 test");
    using covered = project({ "done.toml": `${CACHED}unit.coverage = true\n` });
    for (const _ of [1, 2]) expect((await run(unit, covered.path)).output).toContain("Ran 1 test");
  });
});

describe("coverage", () => {
  const halves = {
    "src/lib.ts": "export function one() {\n  return 1;\n}\nexport function two() {\n  return 2;\n}\n",
    "src/a.spec.ts": spec("expect(one()).toBe(1);", 'import { one } from "./lib";'),
    "it/b.spec.ts": spec("expect(two()).toBe(2);", 'import { two } from "../src/lib";'),
  };
  const THRESHOLD = "[test]\ncoverageThreshold = 1.0\n";
  const EVERYWHERE = `${THRESHOLD}coverage = true\n`;

  it("says a threshold two classes meet only between them was held against one alone", async () => {
    using dir = project({ ...halves, "bunfig.toml": EVERYWHERE });
    for (const [stage, id] of [
      [unit, "unit"],
      [integration, "integration"],
    ] as const) {
      const result = await run(stage, dir.path);
      expect(result.success).toBe(false);
      expect(result.error).toContain(
        `no test failed, but src/lib.ts is below bunfig.toml's coverageThreshold, held against the ${id} specs alone`,
      );
      expect(result.warnings).toBeUndefined();
    }
  });

  it("holds lines and functions to their own floors, and names only the files below", async () => {
    using dir = project({
      ...halves,
      "src/more.ts": "export const three = () => 3;\n",
      "src/a.spec.ts": spec(
        "expect(one() + three()).toBe(4);",
        'import { one } from "./lib";\nimport { three } from "./more";',
      ),
      "bunfig.toml": "[test]\ncoverage = true\ncoverageThreshold = { functions = 0.9 }\n",
    });
    expect((await run(unit, dir.path)).error).toContain("but src/lib.ts is below");
  });

  it("only suggests the threshold when the output does not show it", async () => {
    using dir = project({ ...halves, "bunfig.toml": `${EVERYWHERE}coverageReporter = ["lcov"]\n` });
    expect((await run(unit, dir.path)).error).toBe(
      "exit code 1: no test failed; it may be bunfig.toml's coverageThreshold, which is held against the unit specs alone",
    );
  });

  it("reports a short file count as that, threshold or not", async () => {
    using dir = project({ "src/d.spec.ts": PASS, "bunfig.toml": EVERYWHERE });
    const { error } = await run(unit, dir.path, { args: ["--path-ignore-patterns=src/d.*"] });
    expect(error).toStartWith("bun test ran 1 of the 2 spec files it was given");
    expect(error).not.toContain("coverageThreshold");
  });

  it("gives each measured class a report of its own", async () => {
    const files = { ...halves, "bunfig.toml": '[test]\ncoverage = true\ncoverageReporter = ["lcov"]\n' };
    using both = project(files);
    for (const stage of [unit, integration]) expect((await run(stage, both.path)).success).toBe(true);
    for (const id of ["unit", "integration"])
      expect(existsSync(join(both.path, `coverage/${id}/lcov.info`))).toBe(true);
    using one = project({
      ...files,
      "bunfig.toml": files["bunfig.toml"].replace("coverage = true\n", ""),
      "done.toml": `${TOML}unit.coverage = true\n`,
    });
    expect((await run(unit, one.path)).success).toBe(true);
    expect(existsSync(join(one.path, "coverage/lcov.info"))).toBe(true);
  });

  it("does not blame the threshold for a failing test", async () => {
    using dir = project({ "src/a.spec.ts": spec("expect(1).toBe(2);"), "bunfig.toml": EVERYWHERE });
    expect((await run(unit, dir.path)).error).toBe("exit code 1");
    using broken = project({ "src/a.spec.ts": 'import "./gone";\n', "bunfig.toml": EVERYWHERE });
    expect((await run(unit, broken.path)).error).toBe("exit code 1");
  });

  it("measures only the classes that ask, and says what the threshold then cannot see", async () => {
    using dir = project({
      ...halves,
      "bunfig.toml": THRESHOLD,
      "done.toml": `${TOML}unit.coverage = true\n`,
      "src/a.spec.ts": spec("expect(one() + two()).toBe(3);", 'import { one, two } from "./lib";'),
    });
    const measured = await run(unit, dir.path);
    expect(measured.success).toBe(true);
    expect(measured.output).toContain("% Lines");
    expect(measured.warnings).toEqual([
      "coverage: a file that only the integration and e2e specs load is not held to the threshold, without `coverage = true` in [tests.integration] and [tests.e2e]",
    ]);
    const other = await run(integration, dir.path);
    expect(other.success).toBe(true);
    expect(other.output).not.toContain("% Lines");
  });

  it("refuses a class that asks for coverage where bunfig.toml turns it off", async () => {
    using dir = project({
      "bunfig.toml": `${THRESHOLD}coverage = false\n`,
      "done.toml": `${TOML}unit.coverage = true\n`,
    });
    expect((await run(unit, dir.path)).error).toContain("`coverage = false` in bunfig.toml overrides it");
  });
});
