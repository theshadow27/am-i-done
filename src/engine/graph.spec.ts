import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "../tmp.js";
import { fileMeta } from "./files.js";
import { buildGraph, components, findCycles, graphFromResolved, resolveImports, resolveRelative } from "./graph.js";

const filesOf = (root: string, sources: Record<string, string>) =>
  new Map(Object.entries(sources).map(([path, content]) => [path, fileMeta(root, path, content)]));

describe("resolveRelative", () => {
  const files = new Set(["src/a.ts", "src/b.tsx", "src/c/index.ts", "src/d.js", "src/e.mts"]);
  it.each([
    ["./a", "src/a.ts"],
    ["./a.ts", "src/a.ts"],
    ["./a.js", "src/a.ts"],
    ["./b.js", "src/b.tsx"],
    ["./b.jsx", "src/b.tsx"],
    ["./c", "src/c/index.ts"],
    ["./d.js", "src/d.js"],
    ["./e.mjs", "src/e.mts"],
    ["../src/a?raw", "src/a.ts"],
    ["./missing", undefined],
  ])("%s → %s", (specifier, expected) => expect(resolveRelative("src/x.ts", specifier, files)).toBe(expected));
});

describe("buildGraph", () => {
  it("resolves project imports, leaves packages out, and finds closures, importers and cycles", () => {
    const files = filesOf("/r", {
      "a.ts": 'import "./b"; import "lodash"; import type { T } from "./c";',
      "b.ts": 'import "./c.js"; import "./c";',
      "c.ts": 'export * from "./a";',
      "d.ts": 'import "./d";',
      "e.ts": 'import "./a";',
      "f.ts": 'import "./e"; import "./d";',
    });
    const graph = buildGraph("/r", files);
    expect(graph.edges.get("a.ts")).toEqual(["b.ts"]);
    expect(graph.edges.get("b.ts")).toEqual(["c.ts"]);
    expect(graph.edges.get("f.ts")).toEqual(["d.ts", "e.ts"]);
    expect([...graph.closure("e.ts")].sort()).toEqual(["a.ts", "b.ts", "c.ts", "e.ts"]);
    expect(graph.importers("a.ts").sort()).toEqual(["c.ts", "e.ts"]);
    expect([graph.via("b.ts", "c.ts"), graph.via("b.ts", "a.ts")]).toEqual(["./c.js", undefined]);
    expect(graph.cycles()).toEqual([["a.ts", "b.ts", "c.ts"], ["d.ts"]]);
  });

  it("follows a bare specifier that resolves to a project file, such as a workspace package", () => {
    using dir = tmpDir();
    mkdirSync(join(dir.path, "node_modules/@w/lib"), { recursive: true });
    mkdirSync(join(dir.path, "lib"));
    writeFileSync(join(dir.path, "lib/index.ts"), "export const x = 1;");
    writeFileSync(
      join(dir.path, "node_modules/@w/lib/package.json"),
      JSON.stringify({ name: "@w/lib", main: "../../../lib/index.ts" }),
    );
    writeFileSync(join(dir.path, "app.ts"), 'import "@w/lib"; import "nope";');
    const graph = buildGraph(
      dir.path,
      filesOf(dir.path, { "app.ts": 'import "@w/lib"; import "nope";', "lib/index.ts": "" }),
    );
    expect(graph.edges.get("app.ts")).toEqual(["lib/index.ts"]);
  });

  it("resolves with the files as the known set by default, and keeps the first specifier for a repeated target", () => {
    const files = filesOf("/r", {
      "a.ts": 'import "./b"; import "./b.ts"; import "./b";',
      "b.ts": "export {};\n",
    });
    const resolved = resolveImports("/r", files);
    expect(resolved.get("a.ts")).toEqual([{ to: "b.ts", specifier: "./b" }]);
    const graph = graphFromResolved(
      new Map([
        [
          "a.ts",
          [
            { to: "b.ts", specifier: "./b" },
            { to: "b.ts", specifier: "./b.ts" },
          ],
        ],
        ["b.ts", []],
      ]),
    );
    expect(graph.via("a.ts", "b.ts")).toBe("./b");
    expect(graph.importers("b.ts")).toEqual(["a.ts"]);
    expect(graph.edges.get("a.ts")).toEqual(["b.ts"]);
    expect([...graph.closure("a.ts")].sort()).toEqual(["a.ts", "b.ts"]);
  });
});

describe("components", () => {
  it("finds strongly connected components in a deep chain without recursion", () => {
    const edges = new Map<string, string[]>();
    const n = 20_000;
    for (let i = 0; i < n; i++) edges.set(`f${i}`, [`f${(i + 1) % n}`]);
    const found = components(edges);
    expect(found).toHaveLength(1);
    expect(found[0]).toHaveLength(n);
  });

  it("keeps acyclic nodes as their own components, and shortest cycles first through the start", () => {
    const edges = new Map([
      ["a", ["b", "z"]],
      ["b", ["c", "a"]],
      ["c", ["a"]],
      ["z", []],
    ]);
    expect(components(edges).map((c) => c.join(""))).toEqual(["z", "abc"]);
    expect(findCycles(edges)).toEqual([["a", "b"]]);
  });
});
