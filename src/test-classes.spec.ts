import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { parseConfig } from "./config.js";
import { assignSpecs, configuredClasses, specFiles } from "./test-classes.js";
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
    expect(tests("")).toEqual({});
    expect(configuredClasses(tests("[tests]\n"))).toEqual([]);
  });

  it("gives each class limits that suit it", () => {
    const parsed = tests('[tests]\nunit.files = ["a"]\nintegration.files = ["b"]\ne2e.files = ["c"]\n');
    const shared = { exclude: [], coverage: false };
    expect(parsed).toEqual({
      unit: {
        ...shared,
        files: ["a"],
        timeout_seconds: 60,
        test_timeout_ms: 5000,
        io_fence: false,
        rules: { "no-spawn-in-unit-tests": { helpers: [] } },
      },
      integration: { ...shared, files: ["b"], timeout_seconds: 300, test_timeout_ms: 30_000 },
      e2e: { ...shared, files: ["c"], timeout_seconds: 900, test_timeout_ms: 120_000 },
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

describe("specFiles", () => {
  it("follows Bun's names, and bunfig.toml's root and ignore patterns", () => {
    const listed = ["src/a.spec.ts", "src/b_test.js", "src/spec.ts", "src/browser/c.test.ts", "tools/d.test.tsx"];
    using dir = project([]);
    expect(specFiles(listed, dir.path)).toEqual([
      "src/a.spec.ts",
      "src/b_test.js",
      "src/browser/c.test.ts",
      "tools/d.test.tsx",
    ]);
    writeFileSync(join(dir.path, "bunfig.toml"), '[test]\nroot = "./src/"\npathIgnorePatterns = ["src/browser"]\n');
    expect(specFiles(listed, dir.path)).toEqual(["src/a.spec.ts", "src/b_test.js"]);
    const hidden = [".specs/e.spec.ts", "specs/f.spec.ts"];
    for (const [scanned, found] of [
      [".specs", hidden.slice(0, 1)],
      ["./.specs/", hidden.slice(0, 1)],
      [".", hidden],
      ["./", hidden],
    ] as const) {
      writeFileSync(join(dir.path, "bunfig.toml"), `[test]\nroot = "${scanned}"\n`);
      expect(specFiles(hidden, dir.path)).toEqual([...found]);
    }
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
    using dir = project(["src/a.spec.ts", "src/run.ts", "packages/x/package.json", "fixtures/package.json"]);
    writeFileSync(
      join(dir.path, "packages/x/package.json"),
      '{ "name": "@example/x", "dependencies": { "decimal.js": "1" }, "devDependencies": { "execa": "1" } }',
    );
    const known = ["./src/run.ts", "src/*.ts", "execa/node", "decimal.js", "@example/x/cli", "node:cluster", "bun:ffi"];
    const unknown = ["src/gone.ts", "src/run", "exceca", "@example/y"];
    const toml = `[tests.unit]\nfiles = ["src/**"]\nrules.no-spawn-in-unit-tests.helpers = ${JSON.stringify([...known, ...unknown])}\n`;
    const { problems } = assignSpecs(dir.path, tests(toml));
    expect(problems.map((p) => /helpers: "(.*?)" is no file/.exec(p)?.[1])).toEqual(unknown);
  });
});
