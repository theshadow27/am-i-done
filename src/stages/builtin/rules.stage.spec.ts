import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "../../tmp.js";
import { today } from "../../today.js";
import type { StageOptions } from "../../types.js";
import { addDays } from "../../waivers.js";
import rules, { runRulesStage } from "./rules.stage.js";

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

  it("names a slow rule on a passing run, and prints timings when asked", async () => {
    using dir = project("const a = 1;\n");
    writeFileSync(join(dir.path, "done.toml"), "[rules]\nrecommended = false\nslowRuleMs = 1\n");
    writeFileSync(
      join(dir.path, "scripts/rules/slow-rule.rule.ts"),
      'export default { id: "slow-rule", type: "check", category: "conventions", scold: "slow", guidance: ["go"], check(ctx) { Bun.sleepSync(20); if (ctx.file.relativePath.endsWith("hit.ts")) ctx.violated(1, 1, "hit"); return ctx.checked(); } };\n',
    );
    writeFileSync(
      join(dir.path, "scripts/rules/fixtures/slow-rule__a.ts.fixture"),
      "// @expect 1\n// @path src/hit.ts\nexport {};\n",
    );
    const result = await rules.command({ root: dir.path, args: [], verbose: false } as unknown as StageOptions);
    expect(result.success).toBe(true);
    expect(result.warnings?.some((w) => w.includes('rule "slow-rule" took'))).toBe(true);
    expect(result.warnings?.some((w) => w.startsWith("slowest rules:"))).toBe(true);
    expect(result.output).toContain("rule timings (slowest first):");
    using asked = project("const a = 1;\n");
    const timed = await rules.command({
      root: asked.path,
      args: ["--timings"],
      verbose: false,
    } as unknown as StageOptions);
    expect(timed.output).toContain("rule timings (slowest first):");
    expect(timed.output).toContain("no-todo");
  });

  it("names the slowest rules when the stage is slow even if no rule is over the budget", async () => {
    using dir = project("const a = 1;\n");
    // On a clock that ticks 1ms per reading, each rule here takes 9ms and the stage 31ms (config and
    // rule loading included), so a budget of 15ms is above every rule and below the stage, whatever
    // the machine's load.
    writeFileSync(join(dir.path, "done.toml"), "[rules]\nrecommended = false\nslowRuleMs = 15\n");
    for (const id of ["slow-a", "slow-b"]) {
      writeFileSync(
        join(dir.path, `scripts/rules/${id}.rule.ts`),
        `export default { id: "${id}", type: "check", category: "conventions", scold: "slow", guidance: ["go"], check(ctx) { if (ctx.file.relativePath.endsWith("hit.ts")) ctx.violated(1, 1, "hit"); return ctx.checked(); } };\n`,
      );
      writeFileSync(
        join(dir.path, `scripts/rules/fixtures/${id}__a.ts.fixture`),
        "// @expect 1\n// @path src/hit.ts\nexport {};\n",
      );
    }
    let ticks = 0;
    const result = await runRulesStage({ root: dir.path, args: [], verbose: false }, () => (ticks += 1));
    expect(result.success).toBe(true);
    expect(result.warnings?.some((w) => w.includes("took"))).toBe(false);
    expect(result.warnings?.some((w) => w.startsWith("slowest rules:"))).toBe(true);
    expect(result.output).toContain("rule timings (slowest first):");
  });
});
