import { describe, expect, it } from "bun:test";

import { parseConfig } from "../config.js";
import { testRule } from "../engine/test-rule.js";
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
});
