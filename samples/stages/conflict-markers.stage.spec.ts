import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { StageOptions, StageResult } from "am-i-done";
import { tmpDir } from "am-i-done/tmp";

import stage, { conflictMarkersStage } from "./conflict-markers.stage.js";

// Built at run time, so this spec holds no marker of its own.
const OURS = `${"<".repeat(7)} HEAD`;
const BASE = `${"|".repeat(7)} 864c743`;
const MIDDLE = "=".repeat(7);
const THEIRS = `${">".repeat(7)} feature`;
/** What a Markdown formatter makes of THEIRS. */
const SPACED = `${"> ".repeat(7)}feature`;

const env = () => {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) out[key] = value;
  // Not the developer's own settings: a hooks path or signed commits there would change what git does here.
  return { ...out, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
};

function git(cwd: string, ...args: string[]): boolean {
  const names = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  return Bun.spawnSync(["git", ...names, ...args], { cwd, env: env() }).exitCode === 0;
}

function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** A repository with `files` staged. */
function repo(files: Record<string, string>) {
  const dir = tmpDir();
  git(dir.path, "init", "-q", "-b", "main");
  write(dir.path, files);
  git(dir.path, "add", "-A");
  return dir;
}

const run = (root: string, options: Partial<StageOptions> = {}, allowed?: Record<string, string>) =>
  (allowed ? conflictMarkersStage(allowed) : stage).command({
    root,
    mode: "default",
    env: env(),
    ...options,
  } as StageOptions) as Promise<StageResult & object>;

/** The `file:line` of each finding. */
const places = async (result: Promise<StageResult & object>) => {
  const { output = "" } = (await result) as { output?: string };
  return output.split("\n").map((row) => row.split(": ")[0]);
};

describe("conflict-markers", () => {
  it("finds what a merge left in a changelog, before and after bun fmt has moved it", async () => {
    const log = (item: string) => `# Log\n\n- first\n- ${item}\n  and why\n- last\n`;
    using dir = repo({ "CHANGELOG.md": log("base"), "bunfig.toml": "[fmt]\nprintWidth = 120\n" });
    git(dir.path, "commit", "-q", "-m", "base");
    git(dir.path, "checkout", "-q", "-b", "feature");
    write(dir.path, { "CHANGELOG.md": log("feature") });
    git(dir.path, "commit", "-q", "-a", "-m", "feature");
    git(dir.path, "checkout", "-q", "main");
    write(dir.path, { "CHANGELOG.md": log("main") });
    git(dir.path, "commit", "-q", "-a", "-m", "main");
    expect(await run(dir.path)).toEqual({ success: true });
    expect(git(dir.path, "-c", "merge.conflictStyle=diff3", "merge", "feature")).toBe(false);
    expect(await places(run(dir.path))).toEqual(["CHANGELOG.md:4", "CHANGELOG.md:6", "CHANGELOG.md:10"]);

    Bun.spawnSync([process.execPath, "fmt", "--no-script", "CHANGELOG.md"], { cwd: dir.path, env: env() });
    git(dir.path, "add", "-A");
    const formatted = run(dir.path, { mode: "pre-commit" });
    // Line 12 is the text after the closing marker, which the formatter pulls into the same quote.
    expect(await places(formatted)).toEqual([4, 6, 11, 12].map((line) => `CHANGELOG.md:${line}`));
    expect(await formatted).toMatchObject({ success: false, output: expect.stringContaining(`:11: ${SPACED}`) });
  });

  it("finds a marker wherever a formatter can put it, in any type of tracked text file", async () => {
    using dir = repo({
      ".gitattributes": "bun.lock binary\n",
      "bun.lock": `{\n${OURS}\n`,
      "a/y é.yml": `a:\n    ${THEIRS}\n`,
      "a/t.toml": `${BASE}\r\n`,
      "list.md": `- one\n  - ${OURS}\n  ${BASE}\n`,
      "quote.md": `> ${OURS}\n> ${BASE}\n>\n> ${SPACED}\n`,
      "table.md": `| ${OURS} |\n| - |\n`,
      "joined.html": `<p>${OURS} one ${MIDDLE} two ${THEIRS}</p>\n`,
    });
    write(dir.path, { "untracked.md": OURS });
    expect(await places(run(dir.path))).toEqual([
      "a/t.toml:1",
      "a/y é.yml:2",
      "bun.lock:2",
      "joined.html:1",
      "list.md:2",
      "list.md:3",
      "quote.md:1",
      "quote.md:2",
      "quote.md:4",
      "table.md:1",
    ]);
  });

  it("finds a marker after every kind of list marker, as bun fmt leaves it", async () => {
    const before = ["- ", "* ", "+ ", "1. ", "12) ", "- [ ] ", "> - ", "- 1. "];
    const lines = before.flatMap((text) => [OURS, BASE, THEIRS, SPACED].map((marker) => `${text}${marker}`));
    using dir = repo({ "list.md": `${lines.join("\n")}\n` });
    expect(await places(run(dir.path))).toEqual(lines.map((_, i) => `list.md:${i + 1}`));
  });

  it("leaves alone text that only looks like a marker", async () => {
    using dir = repo({
      "heading.md": `Title\n${MIDDLE}\n\n> Quoted\n> ${MIDDLE}\n`,
      "table.md": `| a | b | c | d | e | f | g |\n|---|---|---|---|---|---|---|\n|||||||\n${"|".repeat(7)} x |\n`,
      "deep.md": `${"> ".repeat(6)}six levels\n`,
      "about.md": `Git writes \`${OURS}\` and \`${THEIRS}\`.\n`,
      "here.sh": `cat <<< "$a"\ncat <<EOF >> out\nEOF\ncat <<<"$b" >>>out\n`,
      "long.txt": `<${OURS}\n>${THEIRS}\n${"<".repeat(7)}\n`,
      "code.ts": `export const a = "${OURS}";\nexport const b = 1 >>> 2;\n// ${SPACED}\n`,
    });
    expect(await run(dir.path)).toEqual({ success: true });
  });

  it("judges what is being committed before a commit, not what is on disk", async () => {
    using dir = repo({ "a.md": `${OURS}\n` });
    write(dir.path, { "a.md": "resolved, not staged\n" });
    expect(await places(run(dir.path, { mode: "pre-commit" }))).toEqual(["a.md:1"]);
    expect(await run(dir.path)).toEqual({ success: true });
    // What `git commit -a` does: the commit comes from an index of its own.
    const indexFile = join(dir.path, ".git/other-index");
    Bun.spawnSync(["git", "add", "a.md"], { cwd: dir.path, env: { ...env(), GIT_INDEX_FILE: indexFile } });
    expect(await run(dir.path, { mode: "pre-commit", indexFile })).toEqual({ success: true });
  });

  it("stops the commit that finishes a merge with its conflict still in it, through a real pre-commit hook", async () => {
    using dir = repo({ "a.md": "base\n" });
    const at = (...args: string[]) => git(dir.path, ...args);
    at("commit", "-q", "-m", "base");
    at("checkout", "-q", "-b", "feature");
    write(dir.path, { "a.md": "feature\n" });
    at("commit", "-q", "-a", "-m", "feature");
    at("checkout", "-q", "main");
    write(dir.path, { "a.md": "main\n" });
    at("commit", "-q", "-a", "-m", "main");
    const script = `
      import stage from ${JSON.stringify(join(import.meta.dir, "conflict-markers.stage.ts"))};
      const options = { root: process.cwd(), mode: "pre-commit", env: process.env, indexFile: process.env.GIT_INDEX_FILE };
      process.exit((await stage.command(options)).success ? 0 : 1);`;
    write(dir.path, { ".git/check.ts": script });
    writeFileSync(join(dir.path, ".git/hooks/pre-commit"), `#!/bin/sh\nexec '${process.execPath}' .git/check.ts\n`, {
      mode: 0o755,
    });
    expect(at("merge", "feature")).toBe(false);
    at("add", "-A");
    expect(at("commit", "-q", "--no-edit")).toBe(false);
    write(dir.path, { "a.md": "both\n" });
    at("add", "-A");
    expect(at("commit", "-q", "--no-edit")).toBe(true);
  });

  it("names files from a project below the top of its repository, however git grep is configured", async () => {
    using dir = repo({ "app/a.md": `${OURS}\n`, "outside.md": `${OURS}\n` });
    for (const key of ["grep.fullName", "grep.column"]) git(dir.path, "config", key, "true");
    git(dir.path, "config", "color.ui", "always");
    expect(await places(run(join(dir.path, "app")))).toEqual(["a.md:1"]);
  });

  it("lets through the files its list names, and fails on an entry that has no reason or no use", async () => {
    using dir = repo({ "docs/[id].md": `${OURS}\n`, "fixtures/one.txt": `${THEIRS}\n`, "b.md": "fine\n" });
    const good = { "docs/[id].md": "a tutorial on merging", "fixtures/**": "input for the parser" };
    expect(await run(dir.path, {}, good)).toEqual({ success: true });
    expect(await run(dir.path, {}, { ...good, "fixtures/**": " ", "b.md": "was a tutorial" })).toMatchObject({
      success: false,
      output:
        'allowed "fixtures/**": say why it may hold conflict markers\n' +
        'allowed "b.md": no conflict marker there, so remove the entry',
    });
  });

  it("takes only * and ** in its list for wildcards", async () => {
    const names = ["docs/[id].md", "docs/i.md", "docs/d.md", "{a,b}.md", "a.md", "!c.md", "a?.md", "ab.md"];
    using dir = repo(Object.fromEntries(names.map((name) => [name, `${OURS}\n`])));
    const allowed = Object.fromEntries(["docs/[id].md", "{a,b}.md", "!c.md", "a?.md"].map((name) => [name, "why"]));
    expect(await places(run(dir.path, {}, allowed))).toEqual(["a.md:1", "ab.md:1", "docs/d.md:1", "docs/i.md:1"]);
    expect(await run(dir.path, {}, { "docs/*.md": "why", "**/*.md": "why" })).toEqual({ success: true });
  });

  it("fails when git cannot run", async () => {
    using dir = tmpDir();
    expect(await run(dir.path)).toEqual({ success: false, error: "git grep failed, so no file was checked" });
  });
});
