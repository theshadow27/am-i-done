import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "../tmp.js";
import { importScans, resetImportScans } from "./files.js";
import {
  GRAPH_CACHE_FILE,
  graphCacheStats,
  openGraphCache,
  resetGraphCacheStats,
  resolutionConfig,
} from "./graph-cache.js";

function tree(files: Record<string, string>) {
  const dir = tmpDir("graph-");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir.path, path, ".."), { recursive: true });
    writeFileSync(join(dir.path, path), content);
  }
  return dir;
}

const listedOf = (files: Record<string, string>) => Object.keys(files).sort();

describe("resolutionConfig", () => {
  it("changes when tsconfig.json or a package.json changes", () => {
    using dir = tree({ "package.json": "{}\n", "tsconfig.json": "{}\n", "src/a.ts": "" });
    const listed = ["package.json", "src/a.ts", "tsconfig.json"];
    const before = resolutionConfig(listed, dir.path);
    writeFileSync(join(dir.path, "package.json"), '{ "name": "p" }\n');
    expect(resolutionConfig(listed, dir.path)).not.toBe(before);
    const mid = resolutionConfig(listed, dir.path);
    writeFileSync(join(dir.path, "tsconfig.json"), '{ "compilerOptions": {} }\n');
    expect(resolutionConfig(listed, dir.path)).not.toBe(mid);
  });
});

describe("openGraphCache", () => {
  const sources = {
    "src/a.ts": 'import "./b";\n',
    "src/b.ts": 'import "./c";\n',
    "src/c.ts": "export {};\n",
  };

  const load = (root: string, files: Record<string, string>) => {
    const listed = listedOf(files);
    const cache = openGraphCache(root, ".am-i-done", listed);
    const metas = new Map(listed.filter((p) => p.endsWith(".ts")).map((p) => [p, cache.file(p, files[p] ?? "")]));
    return { cache, metas, listed };
  };

  it("reuses parsed imports and resolved edges on a second open of an unchanged tree", () => {
    using dir = tree(sources);
    const first = load(dir.path, sources);
    resetImportScans();
    resetGraphCacheStats();
    const graph = first.cache.graph(first.metas);
    expect(graph.edges.get("src/a.ts")).toEqual(["src/b.ts"]);
    first.cache.save(first.metas);
    expect(importScans()).toBe(3);

    resetImportScans();
    resetGraphCacheStats();
    const second = load(dir.path, sources);
    const again = second.cache.graph(second.metas);
    expect(again.cycles()).toEqual(graph.cycles());
    expect(again.via("src/a.ts", "src/b.ts")).toBe("./b");
    expect(importScans()).toBe(0);
    expect(graphCacheStats.parsed).toBe(0);
    expect(graphCacheStats.reusedImports).toBe(3);
    expect(graphCacheStats.reusedEdges).toBe(3);
  });

  it("re-parses only the edited file, and does not keep a stale cycle", () => {
    using dir = tree({ "src/a.ts": 'import "./b";\n', "src/b.ts": 'import "./a";\n' });
    const files = { "src/a.ts": 'import "./b";\n', "src/b.ts": 'import "./a";\n' };
    const first = load(dir.path, files);
    expect(first.cache.graph(first.metas).cycles()).toEqual([["src/a.ts", "src/b.ts"]]);
    first.cache.save(first.metas);

    const edited = { ...files, "src/b.ts": "export {};\n" };
    writeFileSync(join(dir.path, "src/b.ts"), edited["src/b.ts"]);
    resetImportScans();
    resetGraphCacheStats();
    const second = load(dir.path, edited);
    expect(second.cache.graph(second.metas).cycles()).toEqual([]);
    expect(importScans()).toBe(1);
    expect(graphCacheStats.parsed).toBe(1);
  });

  it("re-resolves every edge when a file is added, without re-parsing unchanged files", () => {
    using dir = tree({ "src/a.ts": 'import "./b";\n' });
    const firstFiles = { "src/a.ts": 'import "./b";\n' };
    const first = load(dir.path, firstFiles);
    expect(first.cache.graph(first.metas).edges.get("src/a.ts")).toEqual([]);
    first.cache.save(first.metas);

    const next = { "src/a.ts": 'import "./b";\n', "src/b.ts": "export {};\n" };
    writeFileSync(join(dir.path, "src/b.ts"), next["src/b.ts"]);
    resetImportScans();
    resetGraphCacheStats();
    const second = load(dir.path, next);
    expect(second.cache.graph(second.metas).edges.get("src/a.ts")).toEqual(["src/b.ts"]);
    expect(importScans()).toBe(1);
    expect(graphCacheStats.reusedImports).toBe(1);
  });

  it("re-resolves when package.json changes, even if every source hash is the same", () => {
    using dir = tree({ ...sources, "package.json": "{}\n" });
    const files = { ...sources, "package.json": "{}\n" };
    const first = load(dir.path, files);
    first.cache.graph(first.metas);
    first.cache.save(first.metas);

    writeFileSync(join(dir.path, "package.json"), '{ "name": "p" }\n');
    resetGraphCacheStats();
    const second = load(dir.path, { ...files, "package.json": '{ "name": "p" }\n' });
    second.cache.graph(second.metas);
    expect(graphCacheStats.reusedImports).toBe(3);
    expect(graphCacheStats.reusedEdges).toBe(0);
    expect(graphCacheStats.resolved).toBe(3);
  });

  it("starts cold when the cache file is missing, corrupt, or the wrong shape", () => {
    using dir = tree(sources);
    mkdirSync(join(dir.path, ".am-i-done"), { recursive: true });
    const path = join(dir.path, ".am-i-done", GRAPH_CACHE_FILE);
    for (const body of [
      "not json",
      "[]",
      JSON.stringify({ version: 0, bun: "x", config: "c", known: "k", files: {} }),
      JSON.stringify({ version: 1, bun: 1, config: "c", known: "k", files: {} }),
      JSON.stringify({ version: 1, bun: "x", config: 1, known: "k", files: {} }),
      JSON.stringify({ version: 1, bun: "x", config: "c", known: 1, files: {} }),
      JSON.stringify({ version: 1, bun: "x", config: "c", known: "k", files: [] }),
      JSON.stringify({
        version: 1,
        bun: "x",
        config: "c",
        known: "k",
        files: { "src/a.ts": { hash: 1, imports: [] } },
      }),
      JSON.stringify({
        version: 1,
        bun: "x",
        config: "c",
        known: "k",
        files: { "src/a.ts": { hash: "h", imports: [1] } },
      }),
      JSON.stringify({
        version: 1,
        bun: "x",
        config: "c",
        known: "k",
        files: { "src/a.ts": { hash: "h", imports: [], edges: [{ to: 1, specifier: "./b" }] } },
      }),
      JSON.stringify({
        version: 1,
        bun: "x",
        config: "c",
        known: "k",
        files: { "src/a.ts": { hash: "h", imports: [], edges: [null] } },
      }),
    ]) {
      writeFileSync(path, body);
      resetGraphCacheStats();
      const loaded = load(dir.path, sources);
      loaded.cache.graph(loaded.metas);
      expect(graphCacheStats.parsed).toBe(3);
    }
  });

  it("drops a cached edge whose target is no longer a known file", () => {
    using dir = tree(sources);
    const first = load(dir.path, sources);
    first.cache.graph(first.metas);
    first.cache.save(first.metas);
    const path = join(dir.path, ".am-i-done", GRAPH_CACHE_FILE);
    const raw = JSON.parse(readFileSync(path, "utf8")) as {
      files: Record<string, { edges?: Array<{ to: string; specifier: string }> }>;
    };
    const entry = raw.files["src/a.ts"];
    if (entry === undefined) throw new Error("cache");
    entry.edges = [{ to: "src/gone.ts", specifier: "./gone" }];
    writeFileSync(path, JSON.stringify(raw));
    resetGraphCacheStats();
    const second = load(dir.path, sources);
    expect(second.cache.graph(second.metas).edges.get("src/a.ts")).toEqual(["src/b.ts"]);
    expect(graphCacheStats.resolved).toBeGreaterThan(0);
  });

  it("starts cold when the cache path cannot be read", () => {
    using dir = tree(sources);
    mkdirSync(join(dir.path, ".am-i-done", GRAPH_CACHE_FILE), { recursive: true });
    resetGraphCacheStats();
    const loaded = load(dir.path, sources);
    loaded.cache.graph(loaded.metas);
    expect(graphCacheStats.parsed).toBe(3);
  });

  it("saves imports even when the graph was not built, and drops a file that left the tree", () => {
    using dir = tree(sources);
    const unread = load(dir.path, sources);
    unread.cache.save(unread.metas);
    const first = load(dir.path, sources);
    for (const file of first.metas.values()) void file.imports;
    first.cache.save(first.metas);
    const listed = ["src/a.ts", "src/b.ts"];
    const next = openGraphCache(dir.path, ".am-i-done", listed);
    const metas = new Map(listed.map((p) => [p, next.file(p, sources[p as keyof typeof sources] ?? "")]));
    next.save(metas);
    resetGraphCacheStats();
    resetImportScans();
    const again = openGraphCache(dir.path, ".am-i-done", listed);
    again.file("src/a.ts", sources["src/a.ts"]);
    expect(graphCacheStats.reusedImports).toBe(1);
    const gone = openGraphCache(dir.path, ".am-i-done", listedOf(sources));
    gone.file("src/c.ts", sources["src/c.ts"]);
    expect(graphCacheStats.parsed).toBe(1);
  });

  it("still checks the tree when the cache cannot be written", () => {
    using dir = tree(sources);
    writeFileSync(join(dir.path, ".am-i-done"), "not a directory\n");
    const loaded = load(dir.path, sources);
    expect(loaded.cache.graph(loaded.metas).edges.get("src/a.ts")).toEqual(["src/b.ts"]);
    loaded.cache.save(loaded.metas);
  });

  it("does not scan a non-script file, and keeps a previous entry for a file this run did not load", () => {
    using dir = tree({ ...sources, "README.md": "hi\n" });
    const listed = [...listedOf(sources), "README.md"];
    const cache = openGraphCache(dir.path, ".am-i-done", listed);
    const metas = new Map(listedOf(sources).map((p) => [p, cache.file(p, sources[p as keyof typeof sources] ?? "")]));
    cache.graph(metas);
    cache.save(metas);
    resetGraphCacheStats();
    const again = openGraphCache(dir.path, ".am-i-done", listed);
    const readme = again.file("README.md", "hi\n");
    expect(readme.imports).toEqual([]);
    const partial = new Map([["src/a.ts", again.file("src/a.ts", sources["src/a.ts"])]]);
    again.save(partial);
    const third = openGraphCache(dir.path, ".am-i-done", listed);
    resetImportScans();
    third.file("src/b.ts", sources["src/b.ts"]);
    expect(graphCacheStats.reusedImports).toBeGreaterThan(0);
    expect(importScans()).toBe(0);
  });
});
