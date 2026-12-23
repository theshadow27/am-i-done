import { describe, expect, it } from "bun:test";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { StageOptions } from "am-i-done";
import { tmpDir } from "am-i-done/tmp";

import stage, { buildGraph, DATE_CODE, isUnitSpec, specsReaching, ZONES } from "./zone-matrix.stage.js";

const cleanEnv = () => {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  return env;
};

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    env: cleanEnv(),
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** A repo whose `origin/main` is its first commit, holding `files`. */
function repo(files: Record<string, string>) {
  const dir = tmpDir();
  write(dir.path, files);
  git(dir.path, "init", "-q");
  git(dir.path, "add", "-A");
  git(dir.path, "commit", "-q", "-m", "base");
  git(dir.path, "update-ref", "refs/remotes/origin/main", "HEAD");
  return dir;
}

type Outcome = { success: boolean; error?: string; output?: string; warnings?: string[] };
const run = (root: string) =>
  stage.command({ root, env: cleanEnv(), signal: new AbortController().signal } as StageOptions) as Promise<Outcome>;

const HOUR = "export const hourOf = (ms: number) => new Date(ms).getHours();\n";
const UTC_HOUR = "export const hourOf = (ms: number) => new Date(ms).getUTCHours();\n";
const SPEC = `import { expect, test } from "bun:test";
import { label } from "./label";
test("midnight UTC is hour 0", () => expect(label(0)).toBe("h0"));
`;
const PASSING_SPEC =
  'import { expect, test } from "bun:test";\nimport { at } from "./hour";\ntest("is a date", () => expect(at()).toBeInstanceOf(Date));\n';
const LABEL =
  'import { hourOf } from "./hour";\nimport { join } from "node:path";\nexport const label = (ms: number) => `h${hourOf(ms)}`;\nexport { join };\n';

describe("zone-matrix", () => {
  it("fails in every zone where a spec reaching the changed date code fails", async () => {
    using dir = repo({ "src/hour.ts": UTC_HOUR, "src/label.ts": LABEL, "src/label.spec.ts": SPEC });
    write(dir.path, { "src/hour.ts": HOUR });
    const result = await run(dir.path);
    expect(result.success).toBe(false);
    expect(result.error).toBe(`1 spec(s) reaching src/hour.ts fail in ${ZONES.filter((z) => z !== "UTC").join(", ")}`);
    expect(result.output).toContain("--- TZ=Asia/Kolkata ---");
    expect(result.output).not.toContain("--- TZ=UTC ---");
  });

  it("passes when the specs pass in every zone, and counts untracked files as changed", async () => {
    using dir = repo({ "src/label.ts": LABEL, "src/label.spec.ts": SPEC });
    write(dir.path, { "src/hour.ts": UTC_HOUR });
    expect(await run(dir.path)).toEqual({
      success: true,
      output: `1 spec(s) reaching src/hour.ts pass in ${ZONES.join(", ")}`,
      warnings: [],
    });
  });

  it("runs nothing when the change holds no date code, or was deleted", async () => {
    using dir = repo({ "src/hour.ts": UTC_HOUR, "src/plain.ts": "export const a = 1;\n" });
    write(dir.path, { "src/plain.ts": "export const a = 2;\n" });
    rmSync(join(dir.path, "src/hour.ts"));
    expect(await run(dir.path)).toEqual({ success: true, output: "no changed date code", warnings: [] });
  });

  it("sees every kind of change in a project below the top of its repository", async () => {
    const plain = "export const a = 1;\n";
    using dir = repo({
      "app/src/before.ts": HOUR,
      "app/src/staged.ts": plain,
      "app/src/two words.ts": plain,
      "app/src/é.ts": plain,
      "src/outside.ts": plain,
    });
    const app = join(dir.path, "app");
    write(app, { "src/staged.ts": HOUR });
    renameSync(join(app, "src/before.ts"), join(app, "src/renamed.ts"));
    git(dir.path, "add", "-A");
    write(app, { "src/two words.ts": HOUR, "src/é.ts": HOUR, "src/ü new.ts": HOUR });
    write(dir.path, { "src/outside.ts": HOUR });
    expect(await run(app)).toEqual({
      success: true,
      output: "no unit spec reaches src/renamed.ts, src/staged.ts, src/two words.ts, src/é.ts, src/ü new.ts",
      warnings: [],
    });
  });

  it("says so when no unit spec reaches the change", async () => {
    using dir = repo({ "src/e2e/hour.spec.ts": 'import "../hour";\n' });
    write(dir.path, { "src/hour.ts": HOUR, "docs/notes.ts": HOUR });
    expect(await run(dir.path)).toMatchObject({ success: true, output: "no unit spec reaches src/hour.ts" });
  });

  it("warns and runs nothing when the branch diff cannot be read", async () => {
    using dir = tmpDir();
    git(dir.path, "init", "-q");
    expect(await run(dir.path)).toEqual({
      success: true,
      warnings: ["zone-matrix: no merge base with origin/main, so nothing was swept"],
    });
  });
});

describe("buildGraph", () => {
  it("reverses resolved imports, drops ones outside the repo, and names files it cannot scan", () => {
    using dir = tmpDir();
    const root = join(dir.path, "repo");
    write(dir.path, { "outside.ts": "export {};" });
    write(root, {
      "src/a.ts": '#!/usr/bin/env bun\nimport "./b.js"; import "../../outside"; import "bun:test"; import "./missing";',
      "src/b.ts": "export {};",
      "test/b.test.ts": 'import "../src/b";',
      "src/broken.ts": "import {",
    });
    const graph = buildGraph(root);
    expect(graph.importers).toEqual(new Map([["src/b.ts", new Set(["src/a.ts", "test/b.test.ts"])]]));
    expect(graph.unscannable).toEqual(["src/broken.ts"]);
    expect(graph.files.size).toBe(4);
  });

  it("reads a generic arrow function in .ts, .mts and .cts files, and JSX in a .tsx file", () => {
    using dir = tmpDir();
    write(dir.path, {
      "src/a.ts": 'import "./c"; export const same = <T>() => (x: T) => x;',
      "src/a.mts": 'import "./c"; export const same = <T>() => (x: T) => x;',
      "src/a.cts": 'import "./c"; export const same = <T>() => (x: T) => x;',
      "src/b.tsx": 'import "./c"; export const view = <p>text</p>;',
      "src/c.ts": "export {};",
    });
    const graph = buildGraph(dir.path);
    expect(graph.unscannable).toEqual([]);
    expect(graph.importers.get("src/c.ts")).toEqual(new Set(["src/a.ts", "src/a.mts", "src/a.cts", "src/b.tsx"]));
  });

  it("warns about an unscannable file from the stage", async () => {
    using dir = repo({ "src/broken.ts": "import {" });
    expect((await run(dir.path)).warnings).toEqual(["zone-matrix: could not scan src/broken.ts for imports"]);
  });
});

describe("specsReaching", () => {
  const importers = new Map([
    ["src/date.ts", new Set(["src/mid.ts", "src/date.spec.ts"])],
    ["src/mid.ts", new Set(["src/z.spec.ts", "src/a.spec.ts", "src/e2e/flow.spec.ts", "src/date.ts"])],
  ]);

  it("takes the nearest unit specs first, then by path, and returns the rest", () => {
    expect(specsReaching(["src/date.ts"], importers, 2)).toEqual({
      run: ["src/date.spec.ts", "src/a.spec.ts"],
      left: ["src/z.spec.ts"],
    });
  });

  it("warns from the stage when specs are left out", async () => {
    const specs = Object.fromEntries(
      Array.from({ length: 41 }, (_, i) => [`src/s${String(i).padStart(2, "0")}.spec.ts`, PASSING_SPEC]),
    );
    using dir = repo(specs);
    write(dir.path, { "src/hour.ts": "export const at = () => new Date(0);\n" });
    const result = await run(dir.path);
    expect(result.success).toBe(true);
    expect(result.warnings).toEqual(["zone-matrix: 1 more spec(s) reach the change: src/s40.spec.ts"]);
  });
});

describe("what counts", () => {
  it("recognises date code", () => {
    for (const code of [
      "new Date()",
      "Date.now()",
      "d.setUTCHours(0)",
      "d.toISOString()",
      "new Intl.DateTimeFormat()",
      "Temporal.Now.instant()",
      "process.env.TZ",
      'import { DateTime } from "luxon";',
      'import { tz } from "@date-fns/tz";',
      'import { format } from "date-fns/format";',
    ])
      expect({ code, date: DATE_CODE.test(code) }).toEqual({ code, date: true });
    for (const code of ["const update = 1;", "d.getSeconds()", 'import x from "dates-of-the-week";'])
      expect({ code, date: DATE_CODE.test(code) }).toEqual({ code, date: false });
  });

  it("recognises unit specs", () => {
    expect(isUnitSpec("src/a.spec.ts")).toBe(true);
    expect(isUnitSpec("test/a.test.tsx")).toBe(true);
    expect(isUnitSpec("src/a.ts")).toBe(false);
    expect(isUnitSpec("test/e2e/a.spec.ts")).toBe(false);
    expect(isUnitSpec("src/db.integration.spec.ts")).toBe(false);
  });
});
