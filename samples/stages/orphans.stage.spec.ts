import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { StageOptions } from "am-i-done";
import { tmpDir } from "am-i-done/tmp";

import orphans, { orphansStage, packageEntries, resolveImport, unreachedModules } from "./orphans.stage.js";

function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

const run = (root: string) =>
  orphans.command({ root } as StageOptions) as Promise<{ success: boolean; error?: string; output?: string }>;

describe("orphans stage", () => {
  it("passes when everything is reachable, through .js, index and dynamic imports", async () => {
    using dir = tmpDir();
    write(dir.path, {
      "package.json": JSON.stringify({ main: "./src/index.ts" }),
      "src/index.ts": 'import { a } from "./a.js"; import "./lib"; export const x = import("./lazy");',
      "src/a.ts": 'export const a = 1; import type { T } from "@example/ui";',
      "src/lib/index.ts": "export {};",
      "src/lazy.tsx": "export {};",
    });
    expect(await run(dir.path)).toEqual({ success: true, output: "4 modules, all reachable from 1 entry point(s)" });
  });

  it("follows the imports of an entry point that starts with a #! line", async () => {
    using dir = tmpDir();
    write(dir.path, {
      "package.json": JSON.stringify({ bin: "./src/cli.ts" }),
      "src/cli.ts": '#!/usr/bin/env bun\nimport "./a";',
      "src/a.ts": "export {};",
    });
    expect(await run(dir.path)).toEqual({ success: true, output: "2 modules, all reachable from 1 entry point(s)" });
  });

  it("reads a generic arrow function in .ts, .mts and .cts files, and JSX in a .tsx file", async () => {
    using dir = tmpDir();
    write(dir.path, {
      "package.json": JSON.stringify({ main: "./src/index.ts" }),
      "src/index.ts": 'import "./view"; export const same = <T>() => (x: T) => x;',
      "src/view.tsx": 'import "./m.mjs"; export const view = <p>text</p>;',
      "src/m.mts": 'import "./c.cjs"; export const same = <T>() => (x: T) => x;',
      "src/c.cts": 'import "./a"; export const same = <T>() => (x: T) => x;',
      "src/a.ts": "export {};",
    });
    expect(await run(dir.path)).toEqual({ success: true, output: "5 modules, all reachable from 1 entry point(s)" });
  });

  it("takes a project's own entry points in place of ENTRY_GLOBS", async () => {
    using dir = tmpDir();
    write(dir.path, { "src/plugins/a.ts": "export {};", "src/b.ts": "export {};" });
    const result = await orphansStage(["src/plugins/*.ts"]).command({ root: dir.path } as StageOptions);
    expect(result).toMatchObject({ success: false, output: "src/b.ts" });
  });

  it("names a project's own globs when no entry point resolves", async () => {
    using dir = tmpDir();
    write(dir.path, { "src/a.ts": "export {};", "scripts/run.ts": 'import "../src/a";' });
    const result = await orphansStage(["src/plugins/*.ts", "bin/*.ts"]).command({ root: dir.path } as StageOptions);
    expect(result).toEqual({
      success: false,
      error: "no entry point resolved (package.json main/module/exports/bin, src/plugins/*.ts, bin/*.ts)",
    });
  });

  it("treats imported JSON and CSS as leaves instead of scanning them", async () => {
    using dir = tmpDir();
    write(dir.path, {
      "package.json": JSON.stringify({ main: "./src/index.ts" }),
      "src/index.ts": 'import data from "./data.json"; import "./style.css"; export { data };',
      "src/data.json": '{"a": 1}',
      "src/style.css": "a { color: red }",
    });
    expect(await run(dir.path)).toEqual({ success: true, output: "1 modules, all reachable from 1 entry point(s)" });
  });

  it("keeps a module alive that is imported only for its types", async () => {
    using dir = tmpDir();
    write(dir.path, {
      "package.json": JSON.stringify({ main: "./src/index.ts" }),
      "src/index.ts": 'import type { A } from "./a.js";\nexport type { B } from "./b";\nexport let c: import("./c").C;',
      "src/a.ts": "export type A = 1;",
      "src/b.ts": "export type B = 2;",
      "src/c.ts": "export type C = 3;",
    });
    expect((await run(dir.path)).success).toBe(true);
  });

  it("reports a module only its spec imports, and ignores tests and declarations", async () => {
    using dir = tmpDir();
    write(dir.path, {
      "package.json": JSON.stringify({ bin: { tool: "./src/cli.ts" } }),
      "src/cli.ts": "export {};",
      "src/dead.ts": "export {};",
      "src/dead.spec.ts": 'import "./dead.js";',
      "src/types.d.ts": "export {};",
      "src/fixtures/f.ts": "export {};",
    });
    const result = await run(dir.path);
    expect(result).toMatchObject({ success: false, error: "1 orphan module(s)", output: "src/dead.ts" });
  });

  it("takes scripts as entry points and follows an exports map", () => {
    using dir = tmpDir();
    write(dir.path, {
      "package.json": JSON.stringify({ exports: { ".": { import: "./src/main.ts" }, "./gone": "./dist/gone.js" } }),
      "src/main.ts": "export {};",
      "src/tool.ts": "export {};",
      "scripts/run.ts": 'import "../src/tool.js";',
    });
    expect(unreachedModules(dir.path)).toEqual({ sources: 2, entries: 2, orphans: [] });
  });

  it("fails closed with no source files", async () => {
    using dir = tmpDir();
    write(dir.path, { "package.json": JSON.stringify({ main: "./index.ts" }), "index.ts": "export {};" });
    expect((await run(dir.path)).error).toContain("no source files matched");
  });

  it("fails closed when no entry point resolves", async () => {
    using dir = tmpDir();
    write(dir.path, { "package.json": JSON.stringify({ main: "./dist/index.js" }), "src/a.ts": "export {};" });
    expect((await run(dir.path)).error).toContain("no entry point resolved");
  });

  it("treats a missing or broken package.json as having no entries", () => {
    using dir = tmpDir();
    expect(packageEntries(dir.path)).toEqual([]);
    write(dir.path, { "package.json": "{" });
    expect(packageEntries(dir.path)).toEqual([]);
    write(dir.path, { "package.json": JSON.stringify({ main: null }) });
    expect(packageEntries(dir.path)).toEqual([]);
  });

  it("resolves only relative specifiers to files", () => {
    using dir = tmpDir();
    write(dir.path, { "a.ts": "", "b.tsx": "", "d/index.mts": "", "e.mts": "" });
    const from = join(dir.path, "x.ts");
    expect(resolveImport(from, "@example/ui")).toBeUndefined();
    expect(resolveImport(from, "./a")).toBe(join(dir.path, "a.ts"));
    expect(resolveImport(from, "./a.js")).toBe(join(dir.path, "a.ts"));
    expect(resolveImport(from, "./b.jsx")).toBe(join(dir.path, "b.tsx"));
    expect(resolveImport(from, "./e.mjs")).toBe(join(dir.path, "e.mts"));
    expect(resolveImport(from, "./d")).toBe(join(dir.path, "d/index.mts"));
    expect(resolveImport(from, "./missing")).toBeUndefined();
    expect(resolveImport(from, "./d.json")).toBeUndefined();
  });
});
