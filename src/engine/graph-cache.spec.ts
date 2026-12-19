import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { sha } from "../fingerprint.js";
import { tmpDir } from "../tmp.js";
import { importScans, resetImportScans } from "./files.js";
import {
  cacheTempFiles,
  cacheWriteAllowed,
  GRAPH_CACHE_FILE,
  graphCacheStats,
  openGraphCache,
  resetGraphCacheStats,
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

  it("reuses parsed imports on a second open of an unchanged tree", () => {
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

  it("re-resolves when a file is added, without re-parsing unchanged files", () => {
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

  it("starts cold when the cache file is missing, corrupt, or the wrong shape", () => {
    using dir = tree(sources);
    mkdirSync(join(dir.path, ".am-i-done"), { recursive: true });
    const path = join(dir.path, ".am-i-done", GRAPH_CACHE_FILE);
    for (const body of [
      "not json",
      "[]",
      JSON.stringify({ version: 0, bun: "x", files: {} }),
      JSON.stringify({ version: 4, bun: 1, files: {} }),
      JSON.stringify({ version: 4, bun: "x", files: [] }),
      JSON.stringify({ version: 4, bun: "x", files: { "src/a.ts": { hash: 1, imports: [] } } }),
      JSON.stringify({ version: 4, bun: "x", files: { "src/a.ts": { hash: "h", imports: [1] } } }),
    ]) {
      writeFileSync(path, body);
      resetGraphCacheStats();
      const loaded = load(dir.path, sources);
      loaded.cache.graph(loaded.metas);
      expect(graphCacheStats.parsed).toBe(3);
    }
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
    expect(warm).toEqual(cold);
  });

  it("writes the cache atomically, does not follow a planted temp symlink, and skips a git tree that would see it", () => {
    using plain = tree(sources);
    const loaded = load(plain.path, sources);
    loaded.cache.graph(loaded.metas);
    loaded.cache.save(loaded.metas);
    expect(existsSync(join(plain.path, ".am-i-done", GRAPH_CACHE_FILE))).toBe(true);
    expect(cacheTempFiles(plain.path, ".am-i-done")).toEqual([]);
    expect(cacheTempFiles(plain.path, "no-such-dir")).toEqual([]);
    expect(cacheWriteAllowed(plain.path, ".am-i-done")).toBe(true);

    using planted = tree(sources);
    mkdirSync(join(planted.path, ".am-i-done"), { recursive: true });
    writeFileSync(join(planted.path, "sentinel.txt"), "keep\n");
    symlinkSync(
      join(planted.path, "sentinel.txt"),
      join(planted.path, ".am-i-done", `${GRAPH_CACHE_FILE}.${process.pid}.tmp`),
    );
    const again = load(planted.path, sources);
    again.cache.graph(again.metas);
    again.cache.save(again.metas);
    expect(readFileSync(join(planted.path, "sentinel.txt"), "utf8")).toBe("keep\n");
    expect(existsSync(join(planted.path, ".am-i-done", GRAPH_CACHE_FILE))).toBe(true);

    using repo = tree(sources);
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo.path, env: { PATH: process.env["PATH"] } });
    expect(cacheWriteAllowed(repo.path, ".am-i-done")).toBe(false);
    const dirty = load(repo.path, sources);
    dirty.cache.graph(dirty.metas);
    dirty.cache.save(dirty.metas);
    expect(existsSync(join(repo.path, ".am-i-done", GRAPH_CACHE_FILE))).toBe(false);

    mkdirSync(join(repo.path, ".am-i-done"), { recursive: true });
    const fabricated = {
      version: 4,
      bun: Bun.version,
      files: Object.fromEntries(
        Object.entries(sources).map(([path, content]) => [path, { hash: sha(content), imports: [] }]),
      ),
    };
    writeFileSync(join(repo.path, ".am-i-done", GRAPH_CACHE_FILE), `${JSON.stringify(fabricated)}\n`);
    Bun.spawnSync(["git", "add", "-f", join(".am-i-done", GRAPH_CACHE_FILE)], {
      cwd: repo.path,
      env: { PATH: process.env["PATH"] },
    });
    resetGraphCacheStats();
    const tracked = load(repo.path, sources);
    const trackedGraph = tracked.cache.graph(tracked.metas);
    expect(graphCacheStats.reusedImports).toBe(0);
    expect(trackedGraph.edges.get("src/a.ts")).toEqual(["src/b.ts"]);

    using outside = tmpDir("out-");
    writeFileSync(join(outside.path, GRAPH_CACHE_FILE), "sentinel\n");
    using linked = tree(sources);
    symlinkSync(outside.path, join(linked.path, ".am-i-done"));
    const redirected = load(linked.path, sources);
    redirected.cache.graph(redirected.metas);
    redirected.cache.save(redirected.metas);
    expect(readFileSync(join(outside.path, GRAPH_CACHE_FILE), "utf8")).toBe("sentinel\n");

    using blocked = tree(sources);
    writeFileSync(join(blocked.path, ".am-i-done"), "not a directory\n");
    const asFile = load(blocked.path, sources);
    asFile.cache.graph(asFile.metas);
    asFile.cache.save(asFile.metas);
    expect(readFileSync(join(blocked.path, ".am-i-done"), "utf8")).toBe("not a directory\n");

    using locked = tree(sources);
    mkdirSync(join(locked.path, ".am-i-done"));
    chmodSync(join(locked.path, ".am-i-done"), 0);
    const unreadDir = load(locked.path, sources);
    unreadDir.cache.graph(unreadDir.metas);
    unreadDir.cache.save(unreadDir.metas);
    chmodSync(join(locked.path, ".am-i-done"), 0o755);

    using broken = tree(sources);
    mkdirSync(join(broken.path, ".am-i-done"));
    const realpath = spyOn(fs, "realpathSync").mockImplementation((() => {
      throw new Error("no realpath");
    }) as unknown as typeof fs.realpathSync);
    const unreadable = load(broken.path, sources);
    unreadable.cache.graph(unreadable.metas);
    unreadable.cache.save(unreadable.metas);
    realpath.mockRestore();
    expect(existsSync(join(broken.path, ".am-i-done", GRAPH_CACHE_FILE))).toBe(false);

    using destDir = tree(sources);
    mkdirSync(join(destDir.path, ".am-i-done", GRAPH_CACHE_FILE), { recursive: true });
    const blockedDest = load(destDir.path, sources);
    blockedDest.cache.graph(blockedDest.metas);
    blockedDest.cache.save(blockedDest.metas);
    expect(existsSync(join(destDir.path, ".am-i-done", GRAPH_CACHE_FILE))).toBe(true);

    using writeFail = tree(sources);
    const write = spyOn(fs, "writeFileSync").mockImplementation((() => {
      throw new Error("no write");
    }) as unknown as typeof fs.writeFileSync);
    const failedWrite = load(writeFail.path, sources);
    failedWrite.cache.graph(failedWrite.metas);
    failedWrite.cache.save(failedWrite.metas);
    write.mockRestore();
    expect(existsSync(join(writeFail.path, ".am-i-done", GRAPH_CACHE_FILE))).toBe(false);

    using closeFail = tree(sources);
    const close = spyOn(fs, "closeSync").mockImplementation((() => {
      throw new Error("no close");
    }) as unknown as typeof fs.closeSync);
    const failedClose = load(closeFail.path, sources);
    failedClose.cache.graph(failedClose.metas);
    failedClose.cache.save(failedClose.metas);
    close.mockRestore();
    expect(existsSync(join(closeFail.path, ".am-i-done", GRAPH_CACHE_FILE))).toBe(false);

    Bun.spawnSync(["git", "rm", "--cached", "-q", join(".am-i-done", GRAPH_CACHE_FILE)], {
      cwd: repo.path,
      env: { PATH: process.env["PATH"] },
    });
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
    resetGraphCacheStats();
    resetImportScans();
    third.file("src/b.ts", sources["src/b.ts"]);
    expect(graphCacheStats.reusedImports).toBe(1);
    expect(importScans()).toBe(0);
  });

  it("does not reuse a cache reached through a symlink at import-graph.json", () => {
    const files = { "src/a.ts": 'import "./b";\n', "src/b.ts": 'import "./a";\n' };
    using dir = tree(files);
    mkdirSync(join(dir.path, ".am-i-done"), { recursive: true });
    using outside = tmpDir("linked-cache-");
    const fabricated = {
      version: 4,
      bun: Bun.version,
      files: Object.fromEntries(
        Object.entries(files).map(([path, content]) => [path, { hash: sha(content), imports: [] }]),
      ),
    };
    writeFileSync(join(outside.path, GRAPH_CACHE_FILE), `${JSON.stringify(fabricated)}\n`);
    symlinkSync(join(outside.path, GRAPH_CACHE_FILE), join(dir.path, ".am-i-done", GRAPH_CACHE_FILE));
    resetGraphCacheStats();
    const loaded = load(dir.path, files);
    expect(loaded.cache.graph(loaded.metas).cycles()).toEqual([["src/a.ts", "src/b.ts"]]);
    expect(graphCacheStats.reusedImports).toBe(0);
    expect(readFileSync(join(outside.path, GRAPH_CACHE_FILE), "utf8")).toContain('"imports":[]');
  });

  it("does not trust or write the cache when git cannot confirm the tree is outside a repository", () => {
    using repo = tmpDir("repo-");
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo.path, env: { PATH: process.env["PATH"] } });
    const nested = join(repo.path, "pkg");
    mkdirSync(join(nested, "src"), { recursive: true });
    writeFileSync(join(nested, "src/a.ts"), sources["src/a.ts"]);
    writeFileSync(join(nested, "src/b.ts"), sources["src/b.ts"]);
    writeFileSync(join(nested, "src/c.ts"), sources["src/c.ts"]);
    expect(cacheWriteAllowed(nested, ".am-i-done")).toBe(false);

    const previous = process.env["PATH"];
    process.env["PATH"] = "/nonexistent";
    try {
      expect(cacheWriteAllowed(nested, ".am-i-done")).toBe(false);
      const loaded = load(nested, sources);
      loaded.cache.graph(loaded.metas);
      loaded.cache.save(loaded.metas);
      expect(existsSync(join(nested, ".am-i-done", GRAPH_CACHE_FILE))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previous;
    }
  });

  it("does not create directories outside the project when a nested out_dir parent is a symlink", () => {
    using outside = tmpDir("escape-");
    using dir = tree(sources);
    symlinkSync(outside.path, join(dir.path, "cache"));
    const listed = listedOf(sources);
    const cache = openGraphCache(dir.path, "cache/nested", listed);
    const metas = new Map(listed.map((p) => [p, cache.file(p, sources[p as keyof typeof sources] ?? "")]));
    cache.graph(metas);
    cache.save(metas);
    expect(readdirSync(outside.path)).toEqual([]);
    expect(existsSync(join(outside.path, "nested"))).toBe(false);
  });
});
