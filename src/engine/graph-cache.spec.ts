import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { tmpDir } from "../tmp.js";
import { importScans, resetImportScans } from "./files.js";
import {
  cacheTempFiles,
  cacheWriteAllowed,
  GRAPH_CACHE_FILE,
  graphCacheStats,
  openGraphCache,
  resetGraphCacheStats,
  resolutionConfig,
  resolutionFiles,
  stripJsonc,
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

describe("stripJsonc", () => {
  it("drops comments and trailing commas, and keeps strings intact", () => {
    expect(JSON.parse(stripJsonc('{ "a": "x//y", /* c */ "b": 1, }\n// tail'))).toEqual({ a: "x//y", b: 1 });
    expect(JSON.parse(stripJsonc('{ "a": "x\\"y" }'))).toEqual({ a: 'x"y' });
    expect(stripJsonc("{")).toBe("{");
  });
});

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

  it("follows tsconfig extends, including a base file and jsconfig, and workspace links", () => {
    using dir = tree({
      "package.json": "{}\n",
      "tsconfig.json": '{ "extends": "./tsconfig.base.json" }\n',
      "tsconfig.base.json": '{ "compilerOptions": { "paths": { "@lib/*": ["./src/lib/*"] } } }\n',
      "jsconfig.json": "{}\n",
      "src/a.ts": "",
    });
    const listed = ["jsconfig.json", "package.json", "src/a.ts", "tsconfig.base.json", "tsconfig.json"];
    expect(resolutionFiles(listed, dir.path)).toEqual(listed.filter((p) => p !== "src/a.ts"));
    const before = resolutionConfig(listed, dir.path);
    writeFileSync(join(dir.path, "tsconfig.base.json"), '{ "compilerOptions": {} }\n');
    expect(resolutionConfig(listed, dir.path)).not.toBe(before);
    const mid = resolutionConfig(listed, dir.path);
    writeFileSync(join(dir.path, "jsconfig.json"), '{ "compilerOptions": {} }\n');
    expect(resolutionConfig(listed, dir.path)).not.toBe(mid);

    mkdirSync(join(dir.path, "node_modules/@w"), { recursive: true });
    mkdirSync(join(dir.path, "lib"));
    symlinkSync(join(dir.path, "lib"), join(dir.path, "node_modules/@w/lib"));
    const afterLink = resolutionConfig(listed, dir.path);
    symlinkSync(join(dir.path, "src"), join(dir.path, "node_modules/@w/other"));
    expect(resolutionConfig(listed, dir.path)).not.toBe(afterLink);
  });

  it("reads extends from an array, a missing file, a package config, and a cycle", () => {
    using dir = tree({
      "tsconfig.json": '{ "extends": ["./tsconfig.a.json", "./missing.json", "@cfg/base"] }\n',
      "tsconfig.a.json": '{ "extends": "./tsconfig.json" }\n',
      "node_modules/@cfg/base/tsconfig.json": "{}\n",
    });
    const listed = ["tsconfig.a.json", "tsconfig.json"];
    const files = resolutionFiles(listed, dir.path);
    expect(files).toContain("tsconfig.a.json");
    expect(files.some((p) => p.includes("@cfg/base"))).toBe(true);
    writeFileSync(join(dir.path, "tsconfig.broken.json"), "{");
    expect(resolutionFiles(["tsconfig.broken.json"], dir.path)).toContain("tsconfig.broken.json");
    writeFileSync(join(dir.path, "tsconfig.plain.json"), '{ "extends": 1 }\n');
    expect(resolutionFiles(["tsconfig.plain.json"], dir.path)).toContain("tsconfig.plain.json");
    mkdirSync(join(dir.path, "shared"));
    writeFileSync(join(dir.path, "shared/tsconfig.json"), "{}\n");
    writeFileSync(join(dir.path, "tsconfig.dir.json"), '{ "extends": "./shared" }\n');
    expect(resolutionFiles(["tsconfig.dir.json"], dir.path)).toContain("shared/tsconfig.json");
    expect(resolutionFiles(["tsconfig.dir.json"], dir.path)).not.toContain("shared");
  });

  it("does not crash when extends names a directory, and follows a chain of any filename", () => {
    using dir = tree({
      "tsconfig.json": '{ "extends": "./cfg" }\n',
      "cfg/tsconfig.json": '{ "extends": "../middle.json" }\n',
      "middle.json": '{ "extends": "./common.json" }\n',
      "common.json": '{ "compilerOptions": {} }\n',
    });
    expect(() => resolutionConfig(["tsconfig.json"], dir.path)).not.toThrow();
    expect(resolutionFiles(["tsconfig.json"], dir.path)).toEqual([
      "cfg/tsconfig.json",
      "common.json",
      "middle.json",
      "tsconfig.json",
    ]);
    const before = resolutionConfig(["tsconfig.json"], dir.path);
    writeFileSync(join(dir.path, "common.json"), '{ "compilerOptions": { "baseUrl": "." } }\n');
    expect(resolutionConfig(["tsconfig.json"], dir.path)).not.toBe(before);
  });

  it("hashes a gitignored tsconfig.json", () => {
    using dir = tree({ "tsconfig.json": "{}\n", "src/a.ts": "" });
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir.path, env: { PATH: process.env["PATH"] } });
    writeFileSync(join(dir.path, ".gitignore"), "tsconfig.json\n");
    const before = resolutionConfig(["src/a.ts"], dir.path);
    writeFileSync(join(dir.path, "tsconfig.json"), '{ "compilerOptions": { "baseUrl": "." } }\n');
    expect(resolutionConfig(["src/a.ts"], dir.path)).not.toBe(before);
  });

  it("changes when a nested node_modules link is retargeted", () => {
    using dir = tree({ "app/src/a.ts": "", "pkg-a/index.ts": "", "pkg-b/index.ts": "" });
    mkdirSync(join(dir.path, "app/node_modules"), { recursive: true });
    symlinkSync(join(dir.path, "pkg-a"), join(dir.path, "app/node_modules/lib"));
    const listed = ["app/src/a.ts", "pkg-a/index.ts", "pkg-b/index.ts"];
    const before = resolutionConfig(listed, dir.path);
    unlinkSync(join(dir.path, "app/node_modules/lib"));
    symlinkSync(join(dir.path, "pkg-b"), join(dir.path, "app/node_modules/lib"));
    expect(resolutionConfig(listed, dir.path)).not.toBe(before);
  });

  it("treats a missing or unreadable root as having no config files or links", () => {
    expect(resolutionFiles([], "/no/such/am-i-done-root")).toEqual([]);
    using dir = tree({ "note.txt": "x\n" });
    expect(resolutionFiles([], join(dir.path, "note.txt"))).toEqual([]);
    expect(resolutionConfig([], join(dir.path, "note.txt"))).toEqual(expect.any(String));
    mkdirSync(join(dir.path, "node_modules"));
    chmodSync(join(dir.path, "node_modules"), 0);
    expect(resolutionConfig([], dir.path)).toEqual(expect.any(String));
    chmodSync(join(dir.path, "node_modules"), 0o755);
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
      JSON.stringify({ version: 3, bun: 1, config: "c", known: "k", files: {} }),
      JSON.stringify({ version: 3, bun: "x", config: 1, known: "k", files: {} }),
      JSON.stringify({ version: 3, bun: "x", config: "c", known: 1, files: {} }),
      JSON.stringify({ version: 3, bun: "x", config: "c", known: "k", files: [] }),
      JSON.stringify({
        version: 3,
        bun: "x",
        config: "c",
        known: "k",
        files: { "src/a.ts": { hash: 1, imports: [] } },
      }),
      JSON.stringify({
        version: 3,
        bun: "x",
        config: "c",
        known: "k",
        files: { "src/a.ts": { hash: "h", imports: [1] } },
      }),
      JSON.stringify({
        version: 3,
        bun: "x",
        config: "c",
        known: "k",
        files: { "src/a.ts": { hash: "h", imports: [], edges: [{ to: 1, specifier: "./b" }] } },
      }),
      JSON.stringify({
        version: 3,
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

  it("does not reuse imports written by another Bun version", () => {
    using dir = tree({ "src/a.ts": 'import "./b";\n', "src/b.ts": 'import "./a";\n' });
    const files = { "src/a.ts": 'import "./b";\n', "src/b.ts": 'import "./a";\n' };
    const first = load(dir.path, files);
    expect(first.cache.graph(first.metas).cycles()).toEqual([["src/a.ts", "src/b.ts"]]);
    first.cache.save(first.metas);
    const path = join(dir.path, ".am-i-done", GRAPH_CACHE_FILE);
    const raw = JSON.parse(readFileSync(path, "utf8")) as {
      bun: string;
      files: Record<string, { imports: string[] }>;
    };
    raw.bun = "0.0.0";
    for (const entry of Object.values(raw.files)) entry.imports = [];
    writeFileSync(path, JSON.stringify(raw));
    resetImportScans();
    resetGraphCacheStats();
    const second = load(dir.path, files);
    expect(second.cache.graph(second.metas).cycles()).toEqual([["src/a.ts", "src/b.ts"]]);
    expect(importScans()).toBe(2);
    expect(graphCacheStats.reusedImports).toBe(0);
  });

  it("keeps importers() in file-read order after an incremental edit", () => {
    const files = {
      "src/lib/b.ts": "export {};\n",
      "src/other/c.ts": 'import "../lib/b";\n',
      "src/app/a.ts": 'import "../lib/b";\n',
    };
    using dir = tree(files);
    const first = load(dir.path, files);
    const cold = first.cache.graph(first.metas).importers("src/lib/b.ts");
    first.cache.save(first.metas);

    const edited = { ...files, "src/app/a.ts": 'import "../lib/b";\nexport {};\n' };
    writeFileSync(join(dir.path, "src/app/a.ts"), edited["src/app/a.ts"]);
    const incremental = load(dir.path, edited);
    const warm = incremental.cache.graph(incremental.metas).importers("src/lib/b.ts");
    incremental.cache.save(incremental.metas);

    const freshDir = tree(edited);
    using _ = freshDir;
    const fresh = load(freshDir.path, edited);
    expect(warm).toEqual(cold);
    expect(warm).toEqual(fresh.cache.graph(fresh.metas).importers("src/lib/b.ts"));
  });

  it("writes the cache atomically, and skips the write when git would see an untracked file", () => {
    using plain = tree(sources);
    const loaded = load(plain.path, sources);
    loaded.cache.graph(loaded.metas);
    loaded.cache.save(loaded.metas);
    expect(existsSync(join(plain.path, ".am-i-done", GRAPH_CACHE_FILE))).toBe(true);
    expect(cacheTempFiles(plain.path, ".am-i-done")).toEqual([]);
    expect(cacheTempFiles(plain.path, "no-such-dir")).toEqual([]);
    expect(cacheWriteAllowed(plain.path, ".am-i-done")).toBe(true);

    using repo = tree(sources);
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo.path, env: { PATH: process.env["PATH"] } });
    expect(cacheWriteAllowed(repo.path, ".am-i-done")).toBe(false);
    const dirty = load(repo.path, sources);
    dirty.cache.graph(dirty.metas);
    dirty.cache.save(dirty.metas);
    expect(existsSync(join(repo.path, ".am-i-done", GRAPH_CACHE_FILE))).toBe(false);

    writeFileSync(join(repo.path, ".gitignore"), ".am-i-done/\n");
    expect(cacheWriteAllowed(repo.path, ".am-i-done")).toBe(true);
    const ignored = load(repo.path, sources);
    ignored.cache.graph(ignored.metas);
    ignored.cache.save(ignored.metas);
    expect(existsSync(join(repo.path, ".am-i-done", GRAPH_CACHE_FILE))).toBe(true);
    expect(readdirSync(join(repo.path, ".am-i-done")).some((n) => n.endsWith(".tmp"))).toBe(false);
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
