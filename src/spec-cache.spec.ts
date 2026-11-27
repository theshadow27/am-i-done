import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localPreloads, planSpecs, specHashes } from "./spec-cache.ts";
import test from "./stages/builtin/test.stage.ts";
import { tmpDir } from "./tmp.ts";
import type { StageOptions } from "./types.ts";

function project(files: Record<string, string>) {
  const dir = tmpDir("specs-");
  const all = {
    "package.json": '{ "name": "p" }',
    "done.toml": "[cache]\nspecs = true\n",
    "src/a.ts": "export const a = 1;\n",
    "src/a.spec.ts":
      'import { expect, it } from "bun:test";\nimport { a } from "./a";\nit("a", () => expect(a).toBe(1));\n',
    "src/b.spec.ts": 'import { it } from "bun:test";\nit("b", () => {});\n',
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(join(dir.path, path, ".."), { recursive: true });
    writeFileSync(join(dir.path, path), content);
  }
  return dir;
}

const env = { PATH: process.env["PATH"] };

describe("localPreloads", () => {
  it("reads project-local preloads from bunfig.toml, as a string or a list", () => {
    using none = project({});
    expect(localPreloads(none.path)).toEqual([]);
    using one = project({ "bunfig.toml": '[test]\npreload = "./setup.ts"\n' });
    expect(localPreloads(one.path)).toEqual(["setup.ts"]);
    using many = project({ "bunfig.toml": '[test]\npreload = ["./a/s.ts", "am-i-done/tmp/preload", 3]\n' });
    expect(localPreloads(many.path)).toEqual(["a/s.ts"]);
  });
});

describe("specHashes", () => {
  it("changes a spec's hash when anything it imports changes, and every spec's when shared inputs do", () => {
    using dir = project({
      "bunfig.toml": '[test]\npreload = ["./setup.ts"]\n',
      "setup.ts": 'import "./src/lib";\n',
      "src/lib.ts": "",
    });
    const before = specHashes(dir.path, env);
    expect([...before.keys()]).toEqual(["src/a.spec.ts", "src/b.spec.ts"]);
    writeFileSync(join(dir.path, "src/a.ts"), "export const a = 2;\n");
    const afterImport = specHashes(dir.path, env);
    expect(afterImport.get("src/a.spec.ts")).not.toBe(before.get("src/a.spec.ts"));
    expect(afterImport.get("src/b.spec.ts")).toBe(before.get("src/b.spec.ts"));
    writeFileSync(join(dir.path, "src/lib.ts"), "export {};\n");
    const afterPreload = specHashes(dir.path, env);
    expect(afterPreload.get("src/b.spec.ts")).not.toBe(afterImport.get("src/b.spec.ts"));
    expect(specHashes(dir.path, { ...env, X: "1", PWD: "/" }).get("src/b.spec.ts")).not.toBe(
      afterPreload.get("src/b.spec.ts"),
    );
    expect(specHashes(dir.path, { ...env, PWD: "/" }).get("src/b.spec.ts")).toBe(afterPreload.get("src/b.spec.ts"));
  });
});

describe("planSpecs", () => {
  it("is stale until recorded, then fresh until changed", () => {
    using dir = project({});
    const first = planSpecs(dir.path, ".am-i-done", env);
    expect([first.stale, first.fresh]).toEqual([["src/a.spec.ts", "src/b.spec.ts"], []]);
    first.recordPass();
    expect(planSpecs(dir.path, ".am-i-done", env).stale).toEqual([]);
    writeFileSync(join(dir.path, "src/a.ts"), "export const a = 1; // changed\n");
    expect(planSpecs(dir.path, ".am-i-done", env).stale).toEqual(["src/a.spec.ts"]);
  });
});

describe("the test stage", () => {
  const run = (root: string, over: Partial<StageOptions> = {}) =>
    test.command({ root, args: [], env, context: "sh", signal: new AbortController().signal, ...over } as StageOptions);

  it("runs only the specs whose inputs changed since they passed", async () => {
    using dir = project({});
    expect((await run(dir.path)).output).toContain("ran 2 changed spec(s); 0 unchanged");
    expect(await run(dir.path)).toEqual({ success: true, output: "all 2 spec(s) unchanged since they passed" });
    writeFileSync(join(dir.path, "src/a.ts"), "export const a = 1; // changed\n");
    const third = await run(dir.path);
    expect(third.output).toContain("ran 1 changed spec(s); 1 unchanged");
    expect(third.output).toContain("a.spec.ts");
    expect(third.output).not.toContain("b.spec.ts");
  });

  it("runs everything in CI, with arguments of its own, or with the cache off", async () => {
    using dir = project({});
    for (const over of [{ context: "ci" as const }, { args: ["--bail"] }])
      expect((await run(dir.path, over)).output).not.toContain("changed spec");
    using off = project({ "done.toml": "" });
    expect((await run(off.path)).output).toContain("2 pass");
  });

  it("records nothing when a spec fails", async () => {
    using dir = project({
      "src/b.spec.ts": 'import { expect, it } from "bun:test";\nit("b", () => expect(1).toBe(2));\n',
    });
    const failed = await run(dir.path);
    expect(failed).toMatchObject({ success: false, error: "exit code 1" });
    expect(planSpecs(dir.path, ".am-i-done", env).stale).toHaveLength(2);
  });
});
