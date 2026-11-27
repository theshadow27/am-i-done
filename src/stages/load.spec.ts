import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig } from "../config.ts";
import { tempDir } from "../testing.ts";
import type { StageOptions } from "../types.ts";
import bunVersion, { bunPin } from "./builtin/bun-version.stage.ts";
import lint from "./builtin/lint.stage.ts";
import typecheck from "./builtin/typecheck.stage.ts";
import { BUILTIN_DIR, planStages } from "./load.ts";

/** A project at a temp root with `done.toml` text and stage files (`name → body`) in `dir`. */
function project(toml: string, files: Record<string, string>, dir = "scripts/stages") {
  const root = tempDir();
  mkdirSync(join(root.path, dir), { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root.path, dir, name), body);
  return { root, config: parseConfig(toml, root.path) };
}

const stageFile = (id: string, extra = "") =>
  `export default { id: "${id}", description: "${id} stage", command: "true"${extra} };\n`;

/** A built-in directory with stages a, b (pre-push only) and c (disabled). */
function builtins() {
  const dir = tempDir();
  writeFileSync(join(dir.path, "a.stage.ts"), stageFile("a"));
  writeFileSync(join(dir.path, "b.stage.ts"), stageFile("b", ', modes: ["pre-push"]'));
  writeFileSync(join(dir.path, "c.stage.ts"), stageFile("c", ", enabled: () => false"));
  return dir;
}

const ids = async (toml: string, files: Record<string, string>, mode = "default") => {
  using b = builtins();
  const { root, config } = project(toml, files);
  using _ = root;
  const { plan, all } = await planStages(config, mode, b.path);
  return { run: plan.map((p) => p.stage.id), all: all.map((s) => s.id) };
};

describe("planStages", () => {
  it("loads the recommended built-ins and the project's stages, filtered by mode and capability", async () => {
    expect(await ids("", { "x.stage.ts": stageFile("x") })).toEqual({ run: ["a", "x"], all: ["a", "b", "c", "x"] });
    expect((await ids("", {}, "pre-push")).run).toEqual(["a", "b"]);
  });

  it("loads exactly [stages] load, or no built-ins when recommended is off", async () => {
    expect((await ids('[stages]\nload = ["b"]', { "x.stage.ts": stageFile("x") }, "pre-push")).run).toEqual(["b", "x"]);
    expect((await ids("[stages]\nrecommended = false", { "x.stage.ts": stageFile("x") })).all).toEqual(["x"]);
  });

  it("drops skipped stages, built-in or local", async () => {
    const files = { "x.stage.ts": stageFile("x"), "y.stage.ts": stageFile("y") };
    expect((await ids('[stages]\nskip = ["a", "x"]', files)).run).toEqual(["y"]);
  });

  it("lets a project stage replace a built-in with the same id", async () => {
    const { run, all } = await ids("", { "a.stage.ts": stageFile("a", ', after: ["b"]') });
    expect(run).toEqual(["a"]);
    expect(all).toEqual(["b", "c", "a"]);
  });

  it("names typos in [stages]", async () => {
    await expect(ids('[stages]\nload = ["nope"]\nskip = ["gone"]', {})).rejects.toThrow(
      '[stages] in done.toml: load "nope" is not a built-in stage; skip "gone" is not a stage',
    );
  });

  it("refuses a mode with nothing to run", async () => {
    await expect(ids("[stages]\nrecommended = false", {})).rejects.toThrow('no stages to run in mode "default"');
  });

  it("refuses an invalid stage file, naming the file and every problem", async () => {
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
    using dir = tempDir();
    writeFileSync(join(dir.path, "tsconfig.json"), "{}");
    const { all } = await planStages(parseConfig("", dir.path), "default", BUILTIN_DIR);
    expect(all.map((s) => s.id).sort()).toEqual(["bun-version", "lint", "rules", "test", "typecheck"]);
  });
});

describe("built-in stages", () => {
  const options = (root: string) => ({ root }) as StageOptions;

  it("bun-version compares the running Bun with an exact pin", async () => {
    using dir = tempDir();
    const pin = (value: string) =>
      writeFileSync(join(dir.path, "package.json"), JSON.stringify({ packageManager: value }));
    expect(bunPin(dir.path)).toBeUndefined();
    pin("npm@10.0.0");
    expect(await bunVersion.enabled(dir.path)).toBe(false);
    pin(`bun@${Bun.version}`);
    expect(await bunVersion.enabled(dir.path)).toBe(true);
    expect(await bunVersion.command(options(dir.path))).toBe(true);
    pin("bun@0.0.1");
    expect(await bunVersion.command(options(dir.path))).toEqual({
      success: false,
      error: `Bun ${Bun.version} is running, but package.json pins bun@0.0.1`,
    });
    pin("bun@latest");
    expect(await bunVersion.command(options(dir.path))).toMatchObject({
      error: 'packageManager "bun@latest" is not an exact version',
    });
  });

  it("typecheck and lint run only where their tools are configured; lint only checks in CI", () => {
    using dir = tempDir();
    expect(typecheck.enabled(dir.path)).toBe(false);
    expect(lint.enabled(dir.path)).toBe(false);
    writeFileSync(join(dir.path, "tsconfig.json"), "{}");
    writeFileSync(join(dir.path, "biome.jsonc"), "{}");
    expect(typecheck.enabled(dir.path)).toBe(true);
    expect(lint.enabled(dir.path)).toBe(true);
    const ci = lint.ci({ args: ["--write", "."] } as StageOptions);
    expect(ci).toMatchObject({ args: ["."] });
  });
});
