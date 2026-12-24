import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { tmpDir } from "../../src/tmp.js";
import type { StageOptions, StageResult } from "../../src/types.js";
import coverage, { gaps, readReport } from "./coverage.stage.js";

/** One file of an lcov report: hits by line, and functions hit of those found. */
const record = (path: string, hits: number[], functions: [hit: number, found: number] = [1, 1]) =>
  `TN:\nSF:${path}\nFNF:${functions[1]}\nFNH:${functions[0]}\n${hits.map((n, i) => `DA:${i + 1},${n}\n`).join("")}end_of_record\n`;

describe("gaps", () => {
  const check = (unit: string, integration: string) => gaps(["a.ts"], [readReport(unit), readReport(integration)]);

  it("adds the lines of both reports up", () => {
    expect(check(record("a.ts", [1, 0, 2]), record("a.ts", [0, 3, 0]))).toEqual([]);
    expect(check(record("a.ts", [1, 0, 0]), record("a.ts", [1, 0, 0]))).toEqual(["a.ts: no spec runs line 2, 3"]);
    expect(check(record("a.ts", [1]), record("b.ts", [1]))).toEqual([]);
  });

  it("wants every function of a file from one of them", () => {
    expect(check(record("a.ts", [1], [1, 2]), record("a.ts", [1], [2, 2]))).toEqual([]);
    expect(check(record("a.ts", [1], [1, 2]), record("a.ts", [1], [1, 2]))).toEqual([
      "a.ts: neither class runs every function by itself",
    ]);
  });

  it("names a file no report has", () => {
    expect(check(record("b.ts", [1]), "")).toEqual(["a.ts: no spec loads it"]);
  });
});

describe("the coverage stage", () => {
  it("passes on full coverage, and fails without a report", async () => {
    using dir = tmpDir();
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(dir.path, path)), { recursive: true });
      writeFileSync(join(dir.path, path), text);
    };
    for (const path of ["src/a.ts", "src/a.spec.ts", "src/fixtures/f.ts", "bin/am-i-done.ts"]) put(path, "");
    const run = (): Promise<StageResult> => coverage.command({ root: dir.path } as StageOptions);
    put("coverage/unit/lcov.info", record("src/a.ts", [1, 0]));
    expect((await run()).error).toBe(`no coverage in ${join(dir.path, "coverage/integration/lcov.info")}`);
    put("coverage/integration/lcov.info", record("src/a.ts", [0, 1]));
    expect(await run()).toEqual({ success: true, output: "1 files, every line and function" });
    put("src/new.ts", "");
    expect((await run()).error).toBe("not covered:\n  src/new.ts: no spec loads it");
  });
});
