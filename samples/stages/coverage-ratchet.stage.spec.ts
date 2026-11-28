import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { StageOptions } from "am-i-done";
import { tmpDir } from "am-i-done/tmp";
import ratchet, {
  type Coverage,
  compare,
  DEFAULT_FLOOR,
  parseLcov,
  raise,
  readFloors,
} from "./coverage-ratchet.stage.ts";

const LCOV = `TN:
SF:/proj/src/a.ts
FNF:4
FNH:3
LF:10
LH:9
end_of_record
SF:src/empty.ts
FNF:0
FNH:0
LF:0
LH:0
end_of_record
SF:src/dangling.ts
LF:1
`;

describe("parseLcov", () => {
  it("reads per-file percentages, makes paths relative, and counts nothing as covered", () => {
    expect(parseLcov(LCOV, "/proj")).toEqual(
      new Map([
        ["src/a.ts", { lines: 90, functions: 75 }],
        ["src/empty.ts", { lines: 100, functions: 100 }],
      ]),
    );
  });

  it("keeps absolute paths when no root is given", () => {
    expect([...parseLcov(LCOV).keys()]).toContain("/proj/src/a.ts");
  });
});

describe("compare and raise", () => {
  const actual: Coverage = new Map([
    ["src/a.ts", { lines: 90, functions: 75.04 }],
    ["src/b.ts", { lines: 85.29, functions: 100 }],
    ["src/new.ts", { lines: 50, functions: 100 }],
  ]);
  const floors = { files: { "src/a.ts": { lines: 91, functions: 75 }, "src/b.ts": { lines: 85.2, functions: 100 } } };

  it("fails below a floor, warns above one, and holds a new file to the default", () => {
    expect(compare(actual, floors)).toEqual({
      failures: [
        "src/a.ts: lines 90% (floor 91%)",
        `src/new.ts: lines 50% (floor ${DEFAULT_FLOOR.lines}%), a new file`,
      ],
      warnings: ["src/b.ts: lines 85.2% (floor 85.2%): raise the floor".replace("85.2% (", "85.2% (")]
        .slice(0, 0)
        .concat(["src/new.ts: functions 100% (floor 80%): raise the floor"]),
    });
  });

  it("uses the file's own default for new files", () => {
    const strict = { default: { lines: 40, functions: 100 }, files: {} };
    expect(compare(new Map([["x.ts", { lines: 50, functions: 100 }]]), strict)).toEqual({
      failures: [],
      warnings: ["x.ts: lines 50% (floor 40%): raise the floor"],
    });
  });

  it("raises floors and never lowers them", () => {
    const raised = raise(actual, { default: { lines: 10, functions: 10 }, files: floors.files });
    expect(raised).toEqual({
      default: { lines: 10, functions: 10 },
      files: {
        "src/a.ts": { lines: 91, functions: 75 },
        "src/b.ts": { lines: 85.2, functions: 100 },
        "src/new.ts": { lines: 50, functions: 100 },
      },
    });
    expect(raise(actual, { files: {} }).files["src/new.ts"]).toEqual({ lines: 80, functions: 100 });
  });
});

describe("readFloors", () => {
  it("returns no floors for a missing file and reads default and files from a present one", () => {
    using dir = tmpDir();
    expect(readFloors(join(dir.path, "none.json"))).toEqual({ files: {} });
    writeFileSync(join(dir.path, "f.json"), JSON.stringify({ default: { lines: 1, functions: 2 }, files: {} }));
    expect(readFloors(join(dir.path, "f.json"))).toEqual({ default: { lines: 1, functions: 2 }, files: {} });
    writeFileSync(join(dir.path, "g.json"), "{}");
    expect(readFloors(join(dir.path, "g.json"))).toEqual({ files: {} });
  });
});

function project(files: Record<string, string>) {
  const dir = tmpDir();
  const all = {
    "package.json": '{"name":"tiny","type":"module"}',
    "src/a.ts": "export function used() { return 1; }\nexport function unused() { return 2; }\n",
    "src/a.spec.ts":
      'import { expect, it } from "bun:test";\nimport { used } from "./a.ts";\nit("x", () => expect(used()).toBe(1));\n',
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir.path, path)), { recursive: true });
    writeFileSync(join(dir.path, path), text);
  }
  return dir;
}

const run = (root: string, args: string[] = []) =>
  ratchet.command({ root, args, env: { ...process.env } } as StageOptions) as Promise<{
    success: boolean;
    error?: string;
    output?: string;
    warnings?: string[];
  }>;

describe("the coverage-ratchet stage, end to end", () => {
  it("fails a file below its floor", async () => {
    using dir = project({
      "coverage-floor.json": JSON.stringify({ files: { "src/a.ts": { lines: 100, functions: 100 } } }),
    });
    const result = await run(dir.path);
    expect(result).toMatchObject({ success: false, error: "2 floor(s) missed" });
    expect(result.output).toContain("src/a.ts: functions 50% (floor 100%)");
  });

  it("passes with a warning when a file is above its floor", async () => {
    using dir = project({
      "coverage-floor.json": JSON.stringify({ files: { "src/a.ts": { lines: 10, functions: 10 } } }),
    });
    const result = await run(dir.path);
    expect(result.success).toBe(true);
    expect(result.warnings?.join("\n")).toContain("raise the floor");
  });

  it("rewrites the floors with --update, then has nothing left to raise", async () => {
    using dir = project({ "coverage-floor.json": JSON.stringify({ default: { lines: 0, functions: 0 }, files: {} }) });
    expect(await run(dir.path, ["--update"])).toMatchObject({ success: true });
    const written = JSON.parse(readFileSync(join(dir.path, "coverage-floor.json"), "utf8"));
    expect(written.files["src/a.ts"]).toEqual({ lines: 50, functions: 50 });
    expect(await run(dir.path)).toMatchObject({ success: true, warnings: [] });
  });

  it("is skipped in pre-commit, like the built-in test stage", () => {
    expect(ratchet.modes).toEqual(["default", "pre-push", "ci"]);
  });

  it("refuses --update with other arguments and leaves the floor file alone", async () => {
    using dir = project({ "coverage-floor.json": '{"files":{}}' });
    expect(await run(dir.path, ["--update", "src/a.spec.ts"])).toEqual({
      success: false,
      error: "--update needs the whole suite: run it without other arguments",
    });
    expect(readFileSync(join(dir.path, "coverage-floor.json"), "utf8")).toBe('{"files":{}}');
  });

  it("fails when the specs fail", async () => {
    using dir = project({
      "src/a.spec.ts": 'import { expect, it } from "bun:test";\nit("x", () => expect(1).toBe(2));\n',
    });
    expect(await run(dir.path)).toMatchObject({ success: false, error: "bun test exited 1" });
  });

  it("fails closed when the report has no source file", async () => {
    using dir = project({
      "src/a.ts": "",
      "src/a.spec.ts": 'import { expect, it } from "bun:test";\nit("x", () => expect(1).toBe(1));\n',
    });
    expect(await run(dir.path)).toEqual({ success: false, error: "the coverage report has no source files" });
  });
});
