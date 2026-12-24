import { describe, expect, it } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { parseConfig } from "../config.js";
import { loadRules, runEngine } from "../engine/engine.js";
import { testRule } from "../engine/test-rule.js";
import { tmpDir } from "../tmp.js";
import rule from "./no-spawn-in-unit-tests.rule.js";

/** Fixtures cover the syntax; what done.toml sets is covered here, since a fixture has no done.toml. */
const run = (files: Record<string, string>, toml: string) =>
  testRule(rule, files, { testClasses: parseConfig(toml, "/project").tests });

describe("no-spawn-in-unit-tests", () => {
  it("looks at the unit class's spec files only", async () => {
    const spawn = 'Bun.spawn(["ls"]);\n';
    const files = { "src/a.spec.ts": spawn, "src/a.int.spec.ts": spawn, "src/a.ts": spawn, "src/b_test.ts": spawn };
    const found = await run(files, '[tests.unit]\nfiles = ["src/**"]\nexclude = ["**/*.int.spec.ts"]\n');
    expect(found.map((v) => v.file)).toEqual(["src/a.spec.ts", "src/b_test.ts"]);
  });

  it("flags the configured helpers, however they are written, and not their neighbours", async () => {
    const found = await run(
      {
        "src/testing/run.ts": "export const run = 1;\n",
        "src/testing/index.ts": "export const cli = 1;\n",
        "src/other.ts": "export const other = 1;\n",
        "src/a.spec.ts": [
          'import { run } from "./testing/run.js";',
          'import { cli } from "./testing";',
          'import { other } from "./other";',
          'import { $ } from "execa";',
          'import { node } from "execa/node";',
          'import not from "execa-not";',
          'const late = () => import("./testing/run");',
          "console.log(run, cli, other, $, node, not, late);",
        ].join("\n"),
      },
      '[tests.unit]\nfiles = ["src/**"]\nrules.no-spawn-in-unit-tests.helpers = ["./src/testing/*.ts", "execa"]\n',
    );
    expect(found.map((v) => v.line)).toEqual([1, 2, 4, 5, 7]);
  });

  it("matches an installed file only with a glob that names node_modules", async () => {
    using dir = tmpDir();
    const files = {
      "src/run.ts": "export const run = 1;\n",
      "node_modules/dep/package.json": '{ "name": "dep", "main": "run.ts" }',
      "node_modules/dep/run.ts": "export const run = 1;\n",
      "src/a.spec.ts": 'import { run } from "dep";\nimport { run as own } from "./run";\nconsole.log(run, own);\n',
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir.path, path)), { recursive: true });
      writeFileSync(join(dir.path, path), text);
    }
    const lines = async (helper: string) => {
      const toml = `[tests.unit]\nfiles = ["src/**"]\nrules.no-spawn-in-unit-tests.helpers = ["${helper}"]\n`;
      const config = parseConfig(toml, dir.path);
      const only = { today: "2026-01-01", only: ["no-spawn-in-unit-tests"] };
      return (await runEngine(config, await loadRules(config), only)).violations.map((v) => v.line);
    };
    expect(await lines("**/run.ts")).toEqual([2]);
    expect(await lines("node_modules/dep/*.ts")).toEqual([1]);
  });

  it("sees a helper imported by an alias in a project reached through a link", async () => {
    using dir = tmpDir();
    const root = join(dir.path, "real");
    const files = {
      "tsconfig.json": '{ "compilerOptions": { "paths": { "@t/*": ["./gen/*"] } } }',
      "gen/run.ts": "export const run = 1;\n",
      "src/a.spec.ts": 'import { run } from "@t/run";\nconsole.log(run);\n',
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    symlinkSync(root, join(dir.path, "link"));
    const toml = '[tests.unit]\nfiles = ["src/**"]\nrules.no-spawn-in-unit-tests.helpers = ["gen/run.ts"]\n';
    for (const at of [root, join(dir.path, "link")]) {
      const config = parseConfig(toml, at);
      const only = { today: "2026-01-01", only: ["no-spawn-in-unit-tests"] };
      const { violations } = await runEngine(config, await loadRules(config), only);
      expect(violations.map((v) => `${v.file}:${v.line}`)).toEqual(["src/a.spec.ts:1"]);
    }
  });
});
