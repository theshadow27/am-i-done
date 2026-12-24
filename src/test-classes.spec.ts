import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { parseConfig } from "./config.js";
import { assignSpecs, configuredClasses } from "./test-classes.js";
import { tmpDir } from "./tmp.js";

function project(paths: string[]) {
  const dir = tmpDir("classes-");
  for (const path of paths) {
    mkdirSync(join(dir.path, path, ".."), { recursive: true });
    writeFileSync(join(dir.path, path), "");
  }
  return dir;
}

const tests = (toml: string) => parseConfig(toml, "/r").tests;

describe("[tests] in done.toml", () => {
  it("configures no class by default, nor from an empty table", () => {
    expect(tests("")).toEqual({ slow_file_ms: 8000 });
    expect(configuredClasses(tests("[tests]\n"))).toEqual([]);
  });

  it("gives each class limits that suit it", () => {
    const parsed = tests('[tests]\nunit.files = ["a"]\nintegration.files = ["b"]\ne2e.files = ["c"]\n');
    const shared = { exclude: [], coverage: false };
    expect(parsed).toEqual({
      slow_file_ms: 8000,
      unit: {
        ...shared,
        files: ["a"],
        timeout_seconds: 60,
        test_timeout_ms: 5000,
        slow_file_ms: 8000,
        io_fence: false,
        rules: { "no-spawn-in-unit-tests": { helpers: [] } },
      },
      integration: { ...shared, files: ["b"], timeout_seconds: 300, test_timeout_ms: 30_000, slow_file_ms: 40_000 },
      e2e: { ...shared, files: ["c"], timeout_seconds: 900, test_timeout_ms: 120_000, slow_file_ms: 120_000 },
    });
    expect(configuredClasses(parsed)).toEqual(["unit", "integration", "e2e"]);
  });

  it.each([
    ["an unknown class", '[tests.smoke]\nfiles = ["a"]\n', /tests: .*smoke/],
    ["an unknown key", '[tests.unit]\nfiles = ["a"]\nglobs = ["b"]\n', /tests\.unit: .*globs/],
    ["no files", "[tests.unit]\n", /tests\.unit\.files/],
    ["an unknown rule setting", '[tests.unit]\nfiles = ["a"]\nrules = { nope = {} }\n', /tests\.unit\.rules: .*nope/],
    ["a fence on another class", '[tests.e2e]\nfiles = ["a"]\nio_fence = true\n', /tests\.e2e: .*io_fence/],
    ["unit rules on another class", '[tests.e2e]\nfiles = ["a"]\nrules = {}\n', /tests\.e2e: .*rules/],
  ])("rejects %s", (_, toml, message) => {
    expect(() => tests(toml)).toThrow(message);
  });
});

describe("assignSpecs", () => {
  const SPLIT =
    '[tests.unit]\nfiles = ["src/**"]\nexclude = ["**/*.int.spec.ts"]\n[tests.integration]\nfiles = ["**/*.int.spec.ts"]\n';

  it("puts every spec in its one class", () => {
    using dir = project(["src/a.ts", "src/a.spec.ts", "src/a.int.spec.ts"]);
    const { specs, problems } = assignSpecs(dir.path, tests(SPLIT));
    expect(problems).toEqual([]);
    expect([...specs]).toEqual([
      ["unit", ["src/a.spec.ts"]],
      ["integration", ["src/a.int.spec.ts"]],
    ]);
  });

  it("names a spec Bun would ignore by name", () => {
    using dir = project(["src/a.spec.ts", "src/loud.spec.TS"]);
    expect(assignSpecs(dir.path, tests('[tests.unit]\nfiles = ["src/**"]\n')).problems).toEqual([
      "src/loud.spec.TS would not run: Bun ignores a spec named with its extension in capitals, so rename it",
    ]);
  });

  it("names a spec in no class, a spec in two, and a class with no specs", () => {
    using dir = project(["src/a.spec.ts", "src/b.int.spec.ts", "lost/c.spec.ts"]);
    const overlap = '[tests.unit]\nfiles = ["src/**"]\n[tests.integration]\nfiles = ["src/*.int.spec.ts"]\n';
    const { problems } = assignSpecs(dir.path, tests(`${overlap}[tests.e2e]\nfiles = ["e2e/**", "x/**"]\n`));
    expect(problems).toEqual([
      "lost/c.spec.ts is in no test class, so nothing runs it: add it to one class's `files`",
      "src/b.int.spec.ts is in unit and integration: narrow `files`, or `exclude` it from all but one",
      "[tests.e2e] matches no spec file (e2e/**, x/**): fix `files`, or delete it",
    ]);
  });

  it("names a helper that is no file, no declared dependency and no built-in module", () => {
    using dir = project([
      "src/a.spec.ts",
      "src/run.ts",
      "packages/x/package.json",
      "fixtures/package.json",
      "gen/run.ts",
    ]);
    writeFileSync(join(dir.path, ".gitignore"), "gen/\n");
    writeFileSync(
      join(dir.path, "packages/x/package.json"),
      '{ "name": "@example/x", "dependencies": { "decimal.js": "1" }, "devDependencies": { "execa": "1" } }',
    );
    const known = [
      "./src/run.ts",
      "gen/run.ts",
      "src/*.ts",
      "execa/node",
      "decimal.js",
      "@example/x/cli",
      "node:cluster",
      "bun:ffi",
    ];
    const unknown = ["src/gone.ts", "src/run", "exceca", "@example/y"];
    const toml = `[tests.unit]\nfiles = ["src/**"]\nrules.no-spawn-in-unit-tests.helpers = ${JSON.stringify([...known, ...unknown])}\n`;
    const { problems } = assignSpecs(dir.path, tests(toml));
    expect(problems.map((p) => /helpers: "(.*?)" is no file/.exec(p)?.[1])).toEqual(unknown);
  });

  it("refuses a directory as a helper, which would match none of its files, and says what to write", () => {
    using dir = project(["src/a.spec.ts", "src/testing/run.ts", "util/run.ts"]);
    const problems = (helpers: string[]) => {
      const toml = `[tests.unit]\nfiles = ["src/**"]\nrules.no-spawn-in-unit-tests.helpers = ${JSON.stringify(helpers)}\n`;
      return assignSpecs(dir.path, tests(toml)).problems;
    };
    const message = (helper: string, glob: string) =>
      `[tests.unit.rules.no-spawn-in-unit-tests] helpers: "${helper}" is a directory: write "${glob}" for the files below it`;
    expect(problems(["src/testing", "./src/testing/", "util"])).toEqual([
      message("src/testing", "src/testing/**"),
      message("./src/testing/", "./src/testing/**"),
      message("util", "util/**"),
    ]);
    expect(problems(["src/testing/**", "./src/testing/**", "util/**"])).toEqual([]);
  });
});
