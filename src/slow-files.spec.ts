import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";

import { parseConfig } from "./config.js";
import { slowFileBudget, withSlowFiles } from "./slow-files.js";
import testStage from "./stages/builtin/test.stage.js";
import { bunTest } from "./stages/bun-test.js";
import integration from "./stages/classes/integration.stage.js";
import unit from "./stages/classes/unit.stage.js";
import { tmpDir } from "./tmp.js";
import type { StageOptions, StageResult } from "./types.js";

// Whether a warning is given depends on the host's load, so each spec here says what it is.
const load = spyOn(os, "loadavg");
const loads = (before: number, after = before) =>
  load.mockReturnValueOnce([before, 0, 0]).mockReturnValue([after, 0, 0]);
afterEach(() => load.mockReset());
afterAll(() => load.mockRestore());

const suite = (file: string, seconds: number, inner = "") =>
  `<testsuite name="${file}" file="${file}" time="${seconds}">${inner}</testsuite>`;

const optionsFor = (root: string, over: Partial<StageOptions> = {}) =>
  ({
    root,
    args: [],
    env: { PATH: process.env["PATH"] },
    context: "sh",
    signal: new AbortController().signal,
    failOnOutput: [],
    ...over,
  }) as unknown as StageOptions;

/** Stands in for `bun test`: writes `suites` as its report, where the arguments or `path` say. */
const fake =
  (suites: string, path?: string, result: StageResult = { success: true, output: "ran" }) =>
  async ({ args }: StageOptions): Promise<StageResult> => {
    const outfile = path ?? args.findLast((a) => a.startsWith("--reporter-outfile="))?.split("=")[1];
    if (outfile !== undefined) writeFileSync(outfile, `<testsuites>${suites}</testsuites>`);
    return result;
  };

describe("the warning", () => {
  it("names the files over the budget, slowest first and at most five, and says what to do", async () => {
    using dir = tmpDir();
    loads(1);
    const times = [9, 8, 12.34, 10, 11, 8.5, 60, 9.5];
    const suites = times.map((s, i) => suite(`${i}.spec.ts`, s, suite("a describe", 99))).join("");
    const result = await withSlowFiles(8000, optionsFor(dir.path), fake(suites));
    expect(result).toEqual({
      success: true,
      output: "ran",
      warnings: [
        "slow spec files (over 8s): 6.spec.ts 60.0s, 2.spec.ts 12.3s, 4.spec.ts 11.0s, 3.spec.ts 10.0s, 7.spec.ts 9.5s and 2 more. " +
          "Split the file, share its setup between tests, or move it to the integration class ([tests.integration])",
      ],
    });
  });

  it("keeps the run's own warnings, and does not tell a class to move its files to itself", async () => {
    using dir = tmpDir();
    loads(1);
    const run = fake(suite("a.spec.ts", 2), undefined, { success: true, warnings: ["mine"] });
    expect((await withSlowFiles(1000, optionsFor(dir.path), run, "integration")).warnings).toEqual([
      "mine",
      "slow spec files (over 1s): a.spec.ts 2.0s. Split the file, share its setup between tests",
    ]);
  });

  it.each([
    ["before the run", 500, 1],
    ["during the run", 1, 500],
  ])("is only a line in the log when the machine was overloaded %s", async (_, before, after) => {
    using dir = tmpDir();
    loads(before, after);
    const result = await withSlowFiles(1000, optionsFor(dir.path), fake(suite("a.spec.ts", 2)));
    expect(result.warnings).toBeUndefined();
    expect(result.output).toMatch(
      /^ran\nnot a warning, with a host load of 500\.0 on \d+ cores: slow spec files \(over 1s\): a\.spec\.ts 2\.0s\./,
    );
  });

  it("is not given for a failed run, a run within the budget, or one without a report", async () => {
    using dir = tmpDir();
    loads(1);
    const failed: StageResult = { success: false, output: "1 fail" };
    expect(await withSlowFiles(1000, optionsFor(dir.path), fake(suite("a", 2), undefined, failed))).toBe(failed);
    const within = await withSlowFiles(2000, optionsFor(dir.path), fake(suite("a", 2)));
    expect(within).toEqual({ success: true, output: "ran" });
    expect(await withSlowFiles(1000, optionsFor(dir.path), async () => within)).toBe(within);
  });

  it("asks for no report in CI, with a budget of 0, or beside a reporter in the stage's arguments", async () => {
    using dir = tmpDir();
    loads(1);
    const seen: string[][] = [];
    const run = async ({ args }: StageOptions) => {
      seen.push(args);
      return { success: true };
    };
    await withSlowFiles(1000, optionsFor(dir.path, { context: "ci" }), run);
    await withSlowFiles(0, optionsFor(dir.path), run);
    await withSlowFiles(1000, optionsFor(dir.path, { args: ["--reporter", "dots"] }), run);
    expect(seen).toEqual([[], [], ["--reporter", "dots"]]);
  });
});

describe("a project's own report", () => {
  it.each([
    ["bunfig.toml", [], '[test.reporter]\njunit = "own.xml"\n'],
    ["--reporter-outfile=", ["--reporter=junit", "--reporter-outfile=own.xml"], ""],
    ["--reporter-outfile", ["--reporter", "junit", "--reporter-outfile", "own.xml"], ""],
  ])("named by %s is read, and stays where it was asked for", async (_, args, bunfig) => {
    using dir = tmpDir();
    loads(1);
    writeFileSync(dir.join("bunfig.toml"), bunfig);
    writeFileSync(dir.join("a.spec.ts"), 'import { test } from "bun:test";\ntest("t", () => {});\n');
    const seen: string[][] = [];
    const result = await withSlowFiles(0.0001, optionsFor(dir.path, { args }), (options) => {
      seen.push(options.args);
      return bunTest(options, []);
    });
    expect(seen).toEqual([args]);
    expect(result.warnings).toEqual([expect.stringContaining("a.spec.ts ")]);
    expect(readFileSync(dir.join("own.xml"), "utf8")).toContain("a.spec.ts");
  });

  it("is not read when this run did not write it", async () => {
    using dir = tmpDir();
    loads(1);
    writeFileSync(dir.join("bunfig.toml"), '[test.reporter]\njunit = "own.xml"\n');
    writeFileSync(dir.join("own.xml"), suite("old.spec.ts", 99));
    const result = await withSlowFiles(1000, optionsFor(dir.path), async () => ({ success: true }));
    expect(result).toEqual({ success: true });
  });
});

describe("a file that Bun is told to run several times", () => {
  it.each([
    ["bunfig.toml", [], "[test]\nrerunEach = 4\n"],
    ["the arguments", ["--rerun-each=4"], ""],
  ])("by %s counts once", async (_, args, bunfig) => {
    using dir = tmpDir();
    loads(1);
    writeFileSync(dir.join("bunfig.toml"), bunfig);
    const run = fake(suite("a", 8) + suite("b", 12));
    const { warnings } = await withSlowFiles(2000, optionsFor(dir.path, { args }), run);
    expect(warnings).toEqual([expect.stringContaining("(over 2s): b 3.0s. ")]);
  });
});

describe("the budget", () => {
  const budgets = (toml: string) => {
    const { tests } = parseConfig(toml, "/p");
    return [slowFileBudget(tests), slowFileBudget(tests, "unit"), slowFileBudget(tests, "integration")];
  };
  const CLASSES = '[tests.unit]\nfiles = ["a"]\n[tests.integration]\nfiles = ["b"]\n';

  it("is each class's own, and 0 for the suite turns every class's off", () => {
    expect(budgets(CLASSES)).toEqual([8000, 8000, 40_000]);
    expect(budgets(`[tests]\nslow_file_ms = 3000\n${CLASSES}slow_file_ms = 0\n`)).toEqual([3000, 8000, 0]);
    expect(budgets(`[tests]\nslow_file_ms = 0\n${CLASSES}`)).toEqual([0, 0, 0]);
  });
});

describe("the stages that run specs", () => {
  const SPEC = 'import { beforeAll, test } from "bun:test";\nbeforeAll(() => Bun.sleep(30));\ntest("t", () => {});\n';

  it("warn, under coverage too, and leave no report and the same output behind", async () => {
    using dir = tmpDir();
    writeFileSync(dir.join("done.toml"), "[tests]\nslow_file_ms = 20\n");
    writeFileSync(dir.join("a.spec.ts"), SPEC);
    loads(1);
    const options = optionsFor(dir.path, { args: ["--coverage"] });
    const result = (await testStage.command(options)) as StageResult;
    expect(result).toMatchObject({
      success: true,
      warnings: [expect.stringMatching(/^slow spec files .*a\.spec\.ts /)],
    });
    const plain = await bunTest(options, []);
    const untimed = (text = "") => text.replace(/\[[\d.]+m?s\]/g, "");
    expect(untimed(result.output)).toBe(untimed(plain.output));
    expect(existsSync(dir.join("junit.xml"))).toBe(false);
  });

  it("hold each class to its own budget", async () => {
    using dir = tmpDir();
    const toml = '[tests.unit]\nfiles = ["a.*"]\nslow_file_ms = 20\n[tests.integration]\nfiles = ["b.*"]\n';
    writeFileSync(dir.join("done.toml"), toml);
    for (const name of ["a.spec.ts", "b.spec.ts"]) writeFileSync(dir.join(name), SPEC);
    loads(1);
    const slow = (await unit.command(optionsFor(dir.path))) as StageResult;
    expect(slow.warnings).toEqual([expect.stringMatching(/^slow spec files .*a\.spec\.ts /)]);
    const fine = (await integration.command(optionsFor(dir.path))) as StageResult;
    expect(fine).toMatchObject({ success: true });
    expect(fine.warnings).toBeUndefined();
  });

  it("warn beside the unit fence, a leftover process and the strict temp preload", async () => {
    using dir = tmpDir();
    const files =
      '[tests.unit]\nfiles = ["a.*"]\nslow_file_ms = 20\n[tests.integration]\nfiles = ["b.*"]\nslow_file_ms = 20\n';
    const slow = (name: string) => expect.stringMatching(new RegExp(`^slow spec files .*${name}\\.spec\\.ts `));
    const run = async (stage: typeof unit) => (await stage.command(optionsFor(dir.path))) as StageResult;
    loads(1);

    writeFileSync(dir.join("done.toml"), files.replace("[tests.unit]\n", "[tests.unit]\nio_fence = true\n"));
    const fenced = `import { expect } from "bun:test";\n${SPEC}test("f", () => expect(() => Bun.spawn(["true"])).toThrow("io_fence"));\n`;
    writeFileSync(dir.join("a.spec.ts"), fenced);
    const strict = 'test("s", () => expect(process.env["AM_I_DONE_TMP_STRICT"]).toBe("1"));\n';
    writeFileSync(dir.join("b.spec.ts"), `import { expect } from "bun:test";\n${SPEC}${strict}`);
    expect(await run(unit)).toMatchObject({ success: true, warnings: [slow("a")] });
    expect(await run(integration)).toMatchObject({ success: true, warnings: [slow("b")] });

    writeFileSync(dir.join("done.toml"), files);
    writeFileSync(dir.join("a.spec.ts"), `${SPEC}test("l", () => void Bun.spawn(["sleep", "60"]).unref());\n`);
    const left = expect.stringContaining("the unit specs left processes running");
    expect(await run(unit)).toMatchObject({ success: true, warnings: [left, slow("a")] });
  });
});
