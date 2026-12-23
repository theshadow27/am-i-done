import { describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { discoverSpecs, reading, runsWhenNamed, unreadable } from "./discover-specs.js";
import { tmpDir } from "./tmp.js";

/** Says which file it is, links resolved, so what ran can be read from the output. */
const SPEC = 'import { test } from "bun:test";\ntest("t", () => {});\nconsole.log("RAN " + import.meta.path);\n';
const EXTENSIONS = "js jsx ts tsx mjs cjs mts cts mjsx cjsx mtsx ctsx json md".split(" ");
const NAMES =
  "a.test.ts a_test.ts a_spec.ts _test.ts .spec.ts a-test.ts test.ts a.tests.ts b.Test.ts c_SPEC.ts a.test.d.ts a.spec.x.ts".split(
    " ",
  );

/** Everything the walk could get wrong, in one tree. `project` is the root; `outside` sits beside it. */
function tree() {
  const dir = tmpDir("discover-");
  const files = [
    ...EXTENSIONS.map((e) => `extensions/a.spec.${e}`),
    ...NAMES.map((n) => `names/${n}`),
    ...[
      "ignored",
      ".hidden",
      "src/.deep",
      "node_modules/p",
      "src/node_modules/q",
      "lib/Node_Modules/q",
      "dist",
      "build",
      "br[x]",
      "sp ace",
    ].map((d) => `${d}/d.spec.ts`),
    "real/r.spec.ts",
    "real/plain.ts",
    "loop/l.spec.ts",
    "locked/d.spec.ts",
    "locked/sub/d.spec.ts",
  ];
  for (const path of [...files.map((f) => `project/${f}`), "outside/o.spec.ts"]) {
    mkdirSync(join(dir.path, path, ".."), { recursive: true });
    writeFileSync(join(dir.path, path), SPEC);
  }
  const root = join(dir.path, "project");
  writeFileSync(join(root, ".gitignore"), "ignored/\n");
  Bun.spawnSync(["git", "init", "-q"], { cwd: root, env: { PATH: process.env["PATH"] } });
  const link = (to: string, from: string) => symlinkSync(to, join(root, from));
  link("../real", "src/linked-directory");
  link("../real/plain.ts", "src/linked.spec.ts");
  link("../.hidden", "src/to-hidden");
  link("../../outside", "src/to-outside");
  link("../loop", "loop/again");
  link("nowhere.ts", "src/broken.spec.ts");
  link("../real", ".linked-hidden");
  link("self", "src/self");
  link("self.spec.ts", "src/self.spec.ts");
  link("two", "src/one");
  link("one", "src/two");
  link("../locked/sub", "src/to-locked");
  // Root may read it all the same, and then Bun runs what is in it.
  const locked = join(root, "locked");
  chmodSync(locked, 0o000);
  const unlock = () => chmodSync(locked, 0o755);
  return { root, unlock, [Symbol.dispose]: () => (unlock(), dir[Symbol.dispose]()) };
}

/** The files `bun test` runs, named `paths` or finding its own. */
function ranByBun(root: string, paths: readonly string[] = []) {
  const argv = ["bun", "test", ...paths.map((p) => `./${p}`)];
  const r = Bun.spawnSync(argv, { cwd: root, env: { PATH: process.env["PATH"] }, stdout: "pipe", stderr: "pipe" });
  const output = r.stdout.toString() + r.stderr.toString();
  return {
    output,
    files: [...new Set([...output.matchAll(/^RAN (.*)$/gm)].map((m) => m[1] as string))].sort(),
    count: Number(/across (\d+) files?\./.exec(output)?.[1]),
  };
}

describe("discoverSpecs", () => {
  it.each([
    ["no settings", ""],
    ["a root", 'root = "./real/"'],
    ["a hidden root", 'root = ".hidden"'],
    ["a root outside the project", 'root = "../outside"'],
    ["the project as root", 'root = "."'],
    ["ignored globs", 'pathIgnorePatterns = ["extensions/**", "**/*_spec.ts"]'],
    ["ignored directories", 'pathIgnorePatterns = ["names", "src/to-hidden", "real"]'],
    ["one pattern", 'pathIgnorePatterns = "names/**"'],
    ["patterns that match nothing", 'pathIgnorePatterns = ["names/", "./real/**", "*.spec.ts"]'],
    ["both", 'root = "names"\npathIgnorePatterns = ["names/a.test.ts", "a_test.ts"]'],
  ])("finds what bun test runs, with %s", (_, settings) => {
    using project = tree();
    const { root } = project;
    writeFileSync(join(root, "bunfig.toml"), `[test]\n${settings}\n`);
    const found = discoverSpecs(root);
    const { files, output } = ranByBun(root);
    expect(output).toMatch(/^ 0 fail$/m);
    expect(files.length).toBeGreaterThan(0);
    expect(found.map((p) => realpathSync(join(root, p))).sort()).toEqual(files);
    // And Bun runs each of them, once, when it is given the list.
    expect(ranByBun(root, found)).toMatchObject({ files, count: found.length });
  });

  it("finds a spec with its extension in capitals, which bun test runs only unnamed", () => {
    using project = tree();
    const { root } = project;
    writeFileSync(join(root, "real/loud.spec.TS"), SPEC);
    writeFileSync(join(root, "bunfig.toml"), '[test]\nroot = "real"\n');
    const found = discoverSpecs(root);
    expect(found).toEqual(["real/loud.spec.TS", "real/r.spec.ts"]);
    expect(ranByBun(root).count).toBe(2);
    expect(ranByBun(root, found).count).toBe(1);
    expect(found.map(runsWhenNamed)).toEqual([false, true]);
  });

  it("lists a spec that is there and cannot be read, on which bun test fails", () => {
    using project = tree();
    const { root } = project;
    mkdirSync(join(root, "mixed"));
    for (const name of ["open", "shut"]) writeFileSync(join(root, `mixed/${name}.spec.ts`), SPEC);
    symlinkSync("../locked/d.spec.ts", join(root, "mixed/to-locked.spec.ts"));
    chmodSync(join(root, "mixed/shut.spec.ts"), 0o000);
    writeFileSync(join(root, "bunfig.toml"), '[test]\nroot = "mixed"\n');
    const found = discoverSpecs(root);
    expect(found).toEqual(["mixed/open.spec.ts", "mixed/shut.spec.ts", "mixed/to-locked.spec.ts"]);
    const { count, output } = ranByBun(root);
    expect(count).toBe(3);
    const isRoot = process.getuid?.() === 0;
    expect(/^ (\d) fail$/m.exec(output)?.[1]).toBe(isRoot ? "0" : "2");
  });

  it("takes what the system guards for what its mode hides, which a spec cannot set up everywhere", () => {
    const fails = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    for (const code of ["EPERM", "EACCES"]) expect(reading(fails(code), unreadable("hidden"))).toBe("hidden");
    expect(() => reading(fails("EIO"), unreadable("hidden"))).toThrow("EIO");
  });

  it("stops at an error it does not know", () => {
    using project = tree();
    writeFileSync(join(project.root, "bunfig.toml"), `[test]\nroot = "${"x".repeat(300)}"\n`);
    expect(() => discoverSpecs(project.root)).toThrow("ENAMETOOLONG");
  });

  it("names a file by its own path, and by a link only when nothing else reaches it", () => {
    using project = tree();
    const { root } = project;
    writeFileSync(
      join(root, "bunfig.toml"),
      '[test]\npathIgnorePatterns = ["extensions", "names", "locked", "src/to-locked"]\n',
    );
    expect(discoverSpecs(root)).toEqual([
      "br[x]/d.spec.ts",
      "build/d.spec.ts",
      "dist/d.spec.ts",
      "ignored/d.spec.ts",
      "loop/l.spec.ts",
      "real/r.spec.ts",
      "sp ace/d.spec.ts",
      "src/linked.spec.ts",
      "src/to-hidden/d.spec.ts",
      "src/to-outside/o.spec.ts",
    ]);
  });
});
