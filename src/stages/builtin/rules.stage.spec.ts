import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "../../tmp.js";
import { today } from "../../today.js";
import type { StageOptions } from "../../types.js";
import { addDays } from "../../waivers.js";
import rules from "./rules.stage.js";

const RULE =
  'export default { id: "no-todo", type: "pattern", category: "conventions", pattern: /TODO/g, scold: "No TODOs.", guidance: ["Do it."] WARN };\n';

function project(source: string, warnUntil?: string) {
  const dir = tmpDir();
  mkdirSync(join(dir.path, "scripts/rules/fixtures"), { recursive: true });
  mkdirSync(join(dir.path, "src"));
  writeFileSync(join(dir.path, "done.toml"), "[rules]\nrecommended = false\n");
  writeFileSync(
    join(dir.path, "scripts/rules/no-todo.rule.ts"),
    RULE.replace("WARN", warnUntil ? `, warnUntil: { date: "${warnUntil}", reason: "#1" }` : ""),
  );
  writeFileSync(join(dir.path, "scripts/rules/fixtures/no-todo__a.ts.fixture"), "// @expect 1\nTODO\n");
  writeFileSync(join(dir.path, "src/a.ts"), source);
  return dir;
}

describe("the rules stage", () => {
  it("passes a clean tree", async () => {
    using dir = project("const a = 1;\n");
    expect(await rules.command({ root: dir.path } as StageOptions)).toEqual({
      success: true,
      output: "1 rules over 2 files: 0 violation(s)",
      warnings: [],
    });
  });

  it("fails on a violation, with the report as its output", async () => {
    using dir = project("TODO\n");
    const result = await rules.command({ root: dir.path } as StageOptions);
    expect(result.success).toBe(false);
    expect(result.output).toContain("src/a.ts:1:1");
  });

  it("passes a violation that does not block yet, with a warning", async () => {
    using dir = project("TODO\n", addDays(today(), 30));
    const result = await rules.command({ root: dir.path } as StageOptions);
    expect(result).toMatchObject({ success: true, warnings: ["1 rule violation(s) that do not block yet"] });
  });
});
