import { describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "../tmp.js";
import { fileMeta, listFiles, matchesAny } from "./files.js";

const write = (root: string, files: string[]) => {
  for (const file of files) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), "");
  }
};
const git = (cwd: string, ...args: string[]) =>
  Bun.spawnSync(["git", ...args], { cwd, env: { PATH: process.env["PATH"] } });

describe("listFiles", () => {
  it("in a git repository, lists tracked and unignored files that exist, never node_modules", () => {
    using dir = tmpDir();
    git(dir.path, "init", "-q");
    write(dir.path, [".gitignore", "a.ts", "src/b.ts", "dist/out.js", "gone.ts", "node_modules/x/i.js"]);
    writeFileSync(join(dir.path, ".gitignore"), "dist/\n");
    git(dir.path, "add", "gone.ts");
    rmSync(join(dir.path, "gone.ts"));
    expect(listFiles(dir.path)).toEqual([".gitignore", "a.ts", "src/b.ts"]);
  });

  it("elsewhere, lists every file but build output, node_modules and .git", () => {
    using dir = tmpDir();
    const output = ["dist/a.js", "build/b.js", "coverage/c.json", "web/.next/d.js", ".am-i-done/run.log"];
    write(dir.path, ["a.ts", ".hidden", "node_modules/x/index.js", "deep/node_modules/y.js", "src/c.ts", ...output]);
    expect(listFiles(dir.path)).toEqual([".hidden", "a.ts", "src/c.ts"]);
  });
});

describe("fileMeta", () => {
  it("describes a script, parsing its imports once on demand", () => {
    const meta = fileMeta("/r", "src/a.spec.ts", 'import x from "./x";\nconst y = require("y");\nexport {};');
    expect(meta).toMatchObject({ path: "/r/src/a.spec.ts", relativePath: "src/a.spec.ts", ext: "ts", isTest: true });
    expect(meta.imports).toEqual(["./x", "y"]);
    expect(meta.imports).toBe(meta.imports);
  });

  it("reads the imports of a script that starts with a #! line", () => {
    expect(fileMeta("/r", "bin/a.ts", '#!/usr/bin/env bun\nimport "./x";').imports).toEqual(["./x"]);
  });

  it("uses seeded imports and does not scan the file", () => {
    const meta = fileMeta("/r", "src/a.ts", 'import x from "./x";', ["./cached"]);
    expect(meta.imports).toEqual(["./cached"]);
  });

  it("has no imports for other files, or for scripts that do not parse", () => {
    expect(fileMeta("/r", "Dockerfile", "FROM x").imports).toEqual([]);
    expect(fileMeta("/r", "Dockerfile", "FROM x").ext).toBe("");
    expect(fileMeta("/r", "a.ts", "import {").imports).toEqual([]);
    expect(fileMeta("/r", "a.test.tsx", "").isTest).toBe(true);
    expect(fileMeta("/r", "spec.ts", "").isTest).toBe(false);
  });
});

describe("matchesAny", () => {
  it("matches globs", () => {
    expect(matchesAny(["**/*.ts"], "src/a.ts")).toBe(true);
    expect(matchesAny(["**/*.ts"], "src/a.ts")).toBe(true);
    expect(matchesAny(["src/**", "*.md"], "b/c.ts")).toBe(false);
  });
});
