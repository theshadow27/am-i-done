import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { parseConfig } from "../config.js";
import { tmpDir } from "../tmp.js";
import { today } from "../today.js";
import type { StageOptions } from "../types.js";
import { addDays } from "../waivers.js";
import bunFmt from "./builtin/bun-fmt.stage.js";
import bunLint from "./builtin/bun-lint.stage.js";
import bunVersion, { bunPin } from "./builtin/bun-version.stage.js";
import lint from "./builtin/lint.stage.js";
import typecheck from "./builtin/typecheck.stage.js";
import { BUILTIN_DIR, planStages } from "./load.js";

/** A project at a temp root with `done.toml` text and stage files (`name → body`) in `dir`. */
function project(toml: string, files: Record<string, string>, dir = "scripts/stages") {
  const root = tmpDir();
  mkdirSync(join(root.path, dir), { recursive: true });
  writeFileSync(join(root.path, "done.toml"), toml);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root.path, dir, name), body);
  return { root, config: parseConfig(toml, root.path) };
}

const stageFile = (id: string, extra = "") =>
  `export default { id: "${id}", description: "${id} stage", command: "true"${extra} };\n`;

/** A built-in directory with stages a, b (pre-push only) and c (disabled). */
function builtins() {
  const dir = tmpDir();
  writeFileSync(join(dir.path, "a.stage.ts"), stageFile("a"));
  writeFileSync(join(dir.path, "b.stage.ts"), stageFile("b", ', modes: ["pre-push"]'));
  writeFileSync(join(dir.path, "c.stage.ts"), stageFile("c", ', enabled: () => "no c.json"'));
  return dir;
}

const ids = async (toml: string, files: Record<string, string>, mode = "default") => {
  using b = builtins();
  const { root, config } = project(toml, files);
  using _ = root;
  const { plan, all, absent } = await planStages(config, mode, b.path);
  return { run: plan.map((p) => p.stage.id), all: all.map((s) => s.id), absent };
};

describe("planStages", () => {
  it("loads the recommended built-ins and the project's stages, filtered by mode and capability", async () => {
    expect(await ids("", { "x.stage.ts": stageFile("x") })).toEqual({
      run: ["a", "x"],
      all: ["a", "b", "c", "x"],
      absent: [{ id: "c", why: "no c.json" }],
    });
    const quiet = await ids("", { "y.stage.ts": stageFile("y", ", enabled: () => false") });
    expect(quiet.absent).toContainEqual({ id: "y", why: "its probe said no" });
    expect((await ids("", {}, "pre-push")).run).toEqual(["a", "b"]);
  });

  it("refuses to load a stage whose tools are missing", async () => {
    await expect(ids('[stages]\nload = ["a", "c"]', {})).rejects.toThrow(
      "[stages] load names stages this project cannot run: c (no c.json)",
    );
  });

  it("refuses a warnUntil too far away or without an issue", async () => {
    const warn = (date: string, reason: string) =>
      stageFile("w", `, warnUntil: { date: "${date}", reason: "${reason}" }`);
    await expect(ids("", { "w.stage.ts": warn("2999-01-01", "#1") })).rejects.toThrow(
      /scripts\/stages\/w\.stage\.ts: warnUntil 2999-01-01 is more than 90 days away/,
    );
    await expect(ids("", { "w.stage.ts": warn(addDays(today(), 10), "soon") })).rejects.toThrow(
      "warnUntil's reason must cite an issue",
    );
    expect((await ids("", { "w.stage.ts": warn(addDays(today(), 10), "lands with #9") })).run).toContain("w");
  });

  it("loads exactly [stages] load, or no built-ins when recommended is off", async () => {
    expect((await ids('[stages]\nload = ["b"]', { "x.stage.ts": stageFile("x") }, "pre-push")).run).toEqual(["b", "x"]);
    expect((await ids("[stages]\nrecommended = false", { "x.stage.ts": stageFile("x") })).all).toEqual(["x"]);
  });

  it("drops skipped stages, built-in or local", async () => {
    const files = { "x.stage.ts": stageFile("x"), "y.stage.ts": stageFile("y") };
    expect(
      (await ids('[stages]\nskip = [{ id = "a", reason = "#1" }, { id = "x", reason = "#2" }]', files)).run,
    ).toEqual(["y"]);
  });

  it("lets a project stage replace a built-in with the same id", async () => {
    const { run, all } = await ids("", { "a.stage.ts": stageFile("a", ', after: ["b"]') });
    expect(run).toEqual(["a"]);
    expect(all).toEqual(["b", "c", "a"]);
  });

  it("narrows or widens a built-in's modes from done.toml, and refuses one for a project stage", async () => {
    const toml = '[stages.modes]\na = ["pre-push"]\nb = ["default", "pre-push"]\n';
    expect((await ids(toml, {})).run).toEqual(["b"]);
    expect((await ids(toml, {}, "pre-push")).run).toEqual(["a", "b"]);
    await expect(ids('[stages.modes]\nx = ["ci"]\n', { "x.stage.ts": stageFile("x") })).rejects.toThrow(
      'modes names "x", which is not a built-in stage',
    );
  });

  it("names typos in [stages]", async () => {
    await expect(ids('[stages]\nload = ["nope"]\nskip = [{ id = "gone", reason = "#1" }]', {})).rejects.toThrow(
      '[stages] in done.toml: load "nope" is not a built-in stage; skip "gone" is not a stage',
    );
  });

  it("refuses a mode with nothing to run", async () => {
    await expect(ids("[stages]\nrecommended = false", {})).rejects.toThrow('no stages to run in mode "default"');
  });

  it("refuses an invalid stage file, naming the file and every problem", async () => {
    await expect(ids("", { "n.stage.ts": stageFile("2") })).rejects.toThrow("id: kebab-case");
    const bad = 'export default { id: "Bad_Id", description: "", command: 3, typo: true };\n';
    await expect(ids("", { "bad.stage.ts": bad })).rejects.toThrow(
      /scripts\/stages\/bad\.stage\.ts must `export default` a valid stage:\n {2}id: kebab-case[\s\S]*description[\s\S]*command[\s\S]*typo/,
    );
    await expect(ids("", { "none.stage.ts": "export const x = 1;\n" })).rejects.toThrow("(default export)");
  });

  it("refuses two stages with one id, naming both files", async () => {
    const files = { "one.stage.ts": stageFile("x"), "two.stage.ts": stageFile("x") };
    await expect(ids("", files)).rejects.toThrow(
      'stage id "x" is defined twice: scripts/stages/one.stage.ts and scripts/stages/two.stage.ts',
    );
  });

  it("ignores helper files and folders next to the stages", async () => {
    using b = builtins();
    const { root, config } = project("", { "helper.ts": "throw new Error('loaded');\n" });
    using _ = root;
    mkdirSync(join(root.path, "scripts/stages/_shared"));
    writeFileSync(join(root.path, "scripts/stages/_shared/x.stage.ts"), "throw new Error('loaded');\n");
    expect((await planStages(config, "default", b.path)).plan.map((p) => p.stage.id)).toEqual(["a"]);
  });

  it("loads the real built-ins", async () => {
    using dir = tmpDir();
    writeFileSync(join(dir.path, "tsconfig.json"), "{}");
    const { all } = await planStages(parseConfig("", dir.path), "default", BUILTIN_DIR);
    expect(all.map((s) => s.id).sort()).toEqual([
      "bun-fmt",
      "bun-lint",
      "bun-version",
      "fail-first",
      "lint",
      "rules",
      "test",
      "typecheck",
    ]);
  });
});

describe("test classes", () => {
  const CLASSES =
    '[tests]\nunit.files = ["a"]\nintegration.files = ["b"]\ne2e = { files = ["c"], timeout_seconds = 0 }\n';
  const LEFT_OUT = [
    { id: "integration", why: "runs in mode ci, or with --only integration" },
    { id: "e2e", why: "runs in mode ci, or with --only e2e" },
  ];
  const planned = async (toml: string, mode = "default", requested?: string, files: Record<string, string> = {}) => {
    const { root, config } = project(toml, files);
    using _ = root;
    const { plan, absent } = await planStages(config, mode, BUILTIN_DIR, requested);
    const tests = plan.map((p) => p.stage).filter((s) => s.phase === "test");
    const missing = new Set(["fail-first", "bun-fmt", "bun-lint", "bun-version", "lint", "typecheck"]);
    return {
      plan,
      ids: tests.map((s) => s.id),
      tests,
      absent: absent.filter((a) => !missing.has(a.id)),
    };
  };

  it("change nothing until one is configured", async () => {
    for (const toml of ["", "[tests]\n"]) {
      const { ids, absent } = await planned(toml);
      expect(ids).toEqual(["test"]);
      expect(absent).toEqual([]);
      expect((await planned(toml, "ci", "unit")).ids).toEqual(["test"]);
    }
  });

  it("replace the test stage: unit in every mode, the rest in CI, and what is left out is named", async () => {
    for (const mode of ["default", "pre-commit", "pre-push"]) {
      const { ids: run, absent } = await planned(CLASSES, mode);
      expect([run, absent]).toEqual([["unit"], LEFT_OUT]);
    }
    const ci = await planned(CLASSES, "ci");
    expect(ci.ids).toEqual(["unit", "integration", "e2e"]);
    expect(ci.tests.map((s) => s.timeoutMs)).toEqual([60_000, 300_000, 0]);
    expect(ci.absent).toEqual([]);
  });

  it("run a class asked for by name in any mode", async () => {
    const { ids, absent } = await planned(CLASSES, "default", "integration");
    expect(ids).toEqual(["unit", "integration"]);
    expect(absent).toEqual(LEFT_OUT.slice(1));
  });

  it("configure one class without the others", async () => {
    expect((await planned('[tests.e2e]\nfiles = ["c"]\n', "ci")).ids).toEqual(["e2e"]);
  });

  it("take their modes from [stages.modes], and leave only by a skip with a reason, which is shown", async () => {
    const toml =
      '[stages]\nskip = [{ id = "e2e", reason = "no browser here (#1)" }]\nmodes.integration = ["default"]\n';
    const { ids, absent } = await planned(toml + CLASSES);
    expect(ids).toEqual(["unit", "integration"]);
    expect(absent).toEqual([{ id: "e2e", why: "[stages] skip: no browser here (#1)" }]);
  });

  it("run whatever [stages] load and recommended say", async () => {
    expect((await planned(`[stages]\nload = ["rules"]\n${CLASSES}`)).ids).toEqual(["unit"]);
    expect((await planned(`[stages]\nrecommended = false\n${CLASSES}`)).ids).toEqual(["unit"]);
  });

  it("say what became of test", async () => {
    const stages = '[stages]\nload = ["test"]\nskip = [{ id = "test", reason = "#1" }]\nmodes.test = ["ci"]\n';
    await expect(planned(stages + CLASSES)).rejects.toThrow(
      'load "test" is not a built-in stage ([tests] replaces it with unit, integration, e2e); ' +
        'modes names "test", which is not a built-in stage ([tests] replaces it with unit, integration, e2e); ' +
        'skip "test" is not a stage ([tests] replaces it with unit, integration, e2e)',
    );
  });

  it("stand in for test where a stage names it in after or before", async () => {
    /** What `after` waits for, and what waits for `before`, in the test phase. */
    const edges = async (files: Record<string, string>, mode: string) => {
      const { plan, ids } = await planned(CLASSES, mode, undefined, files);
      const waits = (id: string) => plan.find((p) => p.stage.id === id)?.deps.map((i) => plan[i]?.stage.id) ?? [];
      return {
        after: ids.filter((id) => waits("after").includes(id)),
        before: ids.filter((id) => waits(id).includes("before")),
      };
    };
    const named = {
      "after.stage.ts": stageFile("after", ', phase: "test", after: ["test"]'),
      "before.stage.ts": stageFile("before", ', phase: "test", before: ["test"]'),
    };
    const every = ["unit", "integration", "e2e"];
    expect(await edges(named, "ci")).toEqual({ after: every, before: every });
    // Classes this run leaves out are no reason to stop it.
    expect(await edges(named, "default")).toEqual({ after: ["unit"], before: ["unit"] });
    // A project's own test stage is what the name means where there is one.
    const own = { ...named, "test.stage.ts": stageFile("test", ', phase: "test"') };
    expect(await edges(own, "ci")).toEqual({ after: ["test"], before: ["test"] });
    // fail-first judges the classes' specs, so it waits for them beside a project's own test stage too.
    for (const [files, tests] of [
      [{}, every],
      [{ "test.stage.ts": own["test.stage.ts"] }, ["test", ...every]],
    ] as const) {
      const { plan } = await planned(`${CLASSES}[stages.fail-first]\nenabled = true\n`, "ci", undefined, files);
      const last = plan.at(-1);
      expect(last?.stage.id).toBe("fail-first");
      expect(last?.deps.map((i) => plan[i]?.stage.id)).toEqual(["rules", ...tests]);
    }
    const typo = { "x.stage.ts": stageFile("x", ', phase: "test", after: ["tset"]') };
    await expect(edges(typo, "ci")).rejects.toThrow('stage "x" names unknown stage "tset"');
  });

  it("keep their order when a project stage in place of one names test", async () => {
    const own = {
      "integration.stage.ts": stageFile("integration", ', phase: "test", after: ["test"]'),
      "unit.stage.ts": stageFile("unit", ', phase: "test", before: ["test"]'),
    };
    expect((await planned(CLASSES, "ci", undefined, own)).ids).toEqual(["unit", "integration", "e2e"]);
  });

  it("give way to a project stage with the class's id", async () => {
    const own = { "unit.stage.ts": stageFile("unit", ', phase: "test", modes: ["ci"]') };
    expect(await planned(CLASSES, "default", "integration", own)).toMatchObject({ ids: ["integration"] });
  });
});

describe("built-in stages", () => {
  const options = (root: string) => ({ root }) as StageOptions;

  it("bun-version compares the running Bun with an exact pin", async () => {
    using dir = tmpDir();
    const pin = (value: string) =>
      writeFileSync(join(dir.path, "package.json"), JSON.stringify({ packageManager: value }));
    expect(bunPin(dir.path)).toBeUndefined();
    pin("npm@10.0.0");
    expect(await bunVersion.enabled(dir.path)).toBe('package.json pins no "packageManager": "bun@<version>"');
    pin(`bun@${Bun.version}`);
    expect(await bunVersion.enabled(dir.path)).toBe(true);
    expect(await bunVersion.command(options(dir.path))).toBe(true);
    pin("bun@0.0.1");
    expect(await bunVersion.command(options(dir.path))).toEqual({
      success: false,
      error: `Bun ${Bun.version} is running, but package.json pins bun@0.0.1`,
    });
    pin(`bun@${Bun.version}+sha512.0123abcd`);
    expect(await bunVersion.command(options(dir.path))).toBe(true);
    pin("bun@latest");
    expect(await bunVersion.command(options(dir.path))).toMatchObject({
      error: 'packageManager "bun@latest" is not an exact version',
    });
  });

  it("typecheck and lint run only where their tools are configured, and say why not", () => {
    using dir = tmpDir();
    expect(typecheck.enabled(dir.path)).toBe("no tsconfig.json");
    expect(lint.enabled(dir.path)).toBe("no biome.json");
    expect(bunLint.enabled(dir.path)).toBe("no [lint] in bunfig.toml");
    expect(bunFmt.enabled(dir.path)).toBe("no [fmt] in bunfig.toml");
    writeFileSync(join(dir.path, "tsconfig.json"), "{}");
    writeFileSync(join(dir.path, "biome.jsonc"), "{}");
    writeFileSync(join(dir.path, "bunfig.toml"), "[lint]\n[fmt]\n");
    expect(typecheck.enabled(dir.path)).toBe(true);
    expect(lint.enabled(dir.path)).toBe(true);
    expect(bunLint.enabled(dir.path)).toBe(true);
    expect(bunFmt.enabled(dir.path)).toBe(true);
  });

  it("lint fixes locally, and only checks in CI and before a commit", () => {
    const at = (mode: string) => ({ args: ["--write", "."], mode }) as StageOptions;
    expect(lint.ci(at("ci"))).toMatchObject({ args: ["."] });
    for (const filter of [lint.sh, lint.ai]) {
      expect(filter(at("default"))).toBe(true);
      expect(filter(at("pre-commit"))).toMatchObject({ args: ["."] });
    }
  });

  it("bun-lint and bun-fmt fix locally, and only check in CI and before a commit", () => {
    const lintAt = (mode: string) => ({ args: ["--fix", "."], mode }) as StageOptions;
    expect(bunLint.ci(lintAt("ci"))).toMatchObject({ args: ["."] });
    for (const filter of [bunLint.sh, bunLint.ai]) {
      expect(filter(lintAt("default"))).toBe(true);
      expect(filter(lintAt("pre-commit"))).toMatchObject({ args: ["."] });
    }
    const fmtAt = (mode: string) => ({ args: ["."], mode }) as StageOptions;
    expect(bunFmt.ci(fmtAt("ci"))).toMatchObject({ args: ["--check", "."] });
    for (const filter of [bunFmt.sh, bunFmt.ai]) {
      expect(filter(fmtAt("default"))).toBe(true);
      expect(filter(fmtAt("pre-push"))).toMatchObject({ args: ["--check", "."] });
    }
  });
});
