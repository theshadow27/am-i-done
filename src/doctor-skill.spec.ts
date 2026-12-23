import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { z } from "zod";

import { amIDone, type Io } from "./cli/am-i-done.js";
import { doingItWrong } from "./cli/doing-it-wrong.js";
import { init, SKILL, TEMPLATES } from "./cli/init.js";
import { parseConfig } from "./config.js";
import { recordingLogger } from "./testing.js";
import { tmpDir } from "./tmp.js";

/**
 * The doctor skill cites this package's files, headings, commands and settings, and nothing else
 * would notice one going stale. Every code span in it has to be one of the kinds checked below, or
 * be listed in `OTHER`, so a new citation cannot arrive unchecked.
 */

const ROOT = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const text = readFileSync(join(TEMPLATES, SKILL), "utf8");
const [, frontMatter = "", body = ""] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? [];
const blocks = [...body.matchAll(/^```(\w*)\n([\s\S]*?)^```$/gm)].map((m) => ({ lang: m[1], code: m[2] ?? "" }));
const prose = body.replace(/^```[\s\S]*?^```$/gm, "");
const spans = [...new Set([...prose.matchAll(/`([^`]+)`/g)].map((m) => (m[1] ?? "").replace(/\s+/g, " ")))];

/** Settings and headings of two features that are not on main yet. Delete this when they are: the specs then say so. */
const PENDING = {
  tables: ["stages.fail-first", "tests.unit", "tests.integration", "tests.e2e"],
  headings: ["### Fail first (opt-in)", "### Test classes (opt-in)"],
};

/** Spans that name something outside this package: other tools' commands, files and settings. */
const OTHER = [
  "--no-install",
  "bun test",
  "git log",
  "git ls-files",
  "git config --get",
  "git log --stat",
  "catalog:",
  "fetch-depth: 0",
  ".spec.ts",
  ".test.ts",
];

/** Stage ids the skill names. */
const STAGES = ["fail-first", "test"];

const HEADING = /^#{2,3} /;
const SETTING = /^\[([\w.-]+)\](?: (\w+))?$/;
const COMMAND = /^(?:bunx --no-install |bun run )?(am-i-done|doing-it-wrong)( .*)?$/;
const PACKAGE_FILE = /^node_modules\/am-i-done\/(.+)$/;

const kinds: Array<[string, (span: string) => boolean]> = [
  ["heading", (s) => HEADING.test(s)],
  ["setting", (s) => SETTING.test(s)],
  ["command", (s) => COMMAND.test(s)],
  ["package file", (s) => PACKAGE_FILE.test(s)],
  ["stage", (s) => STAGES.includes(s)],
  ["other", (s) => OTHER.includes(s)],
];
const ofKind = (name: string) => spans.filter((s) => kinds.some(([kind, is]) => kind === name && is(s)));

/** A done.toml table with what it requires, so a rejection can only be about its name or the key. */
const table = (name: string) => `[${name}]\n${name.startsWith("tests.") ? 'files = ["src/**"]\n' : ""}`;

const io = (cwd: string): Io & { console: ReturnType<typeof recordingLogger> } => ({
  cwd,
  env: {},
  console: recordingLogger(),
  isTTY: false,
});

describe("the doctor skill", () => {
  it("has front matter with its directory's name and says when to use it", () => {
    const meta = z
      .strictObject({ name: z.string(), description: z.string().max(1024) })
      .parse(Bun.YAML.parse(frontMatter));
    expect(meta.name).toBe(basename(dirname(SKILL)));
    expect(meta.description).toContain("Use when ");
    expect(text.split("\n").length).toBeLessThan(150);
  });

  it("cites nothing these specs do not check", () => {
    expect(spans.filter((s) => !kinds.some(([, is]) => is(s)))).toEqual([]);
    expect(OTHER.filter((s) => !spans.includes(s))).toEqual([]);
  });

  it("cites files that exist", () => {
    const local = ofKind("package file").map((s) => PACKAGE_FILE.exec(s)?.[1] ?? "");
    const urls = [...body.matchAll(/https?:\/\/[^\s)>]+/g)].map(([url]) => url);
    const onMain = "https://github.com/theshadow27/am-i-done/blob/main/";
    expect(urls.filter((url) => !url.startsWith(onMain))).toEqual([]);
    const cited = [...local, ...urls.map((url) => url.slice(onMain.length))];
    expect(cited).toContain("docs/bootstrap.md");
    expect(cited.filter((path) => !existsSync(join(ROOT, path)))).toEqual([]);
  });

  it("cites headings the guide or the README has", () => {
    const lines = new Set(`${read("docs/bootstrap.md")}\n${read("README.md")}`.split("\n"));
    expect(ofKind("heading").filter((h) => !lines.has(h))).toEqual(PENDING.headings);
  });

  it("cites commands and flags the CLI accepts", async () => {
    using dir = tmpDir();
    const commands = ofKind("command").map((s) => COMMAND.exec(s) ?? []);
    expect(commands.length).toBeGreaterThan(2);
    for (const [, bin, rest = ""] of commands) {
      const args = rest.split(" ").filter(Boolean);
      const [run, argv] =
        bin === "doing-it-wrong" ? [doingItWrong, args] : args[0] === "init" ? [init, args.slice(1)] : [amIDone, args];
      // --help parses every flag, then stops: an unknown one throws first.
      expect(await run([...argv, "--help"], io(dir.path))).toBe(0);
      await expect(run([...argv, "--no-such-flag"], io(dir.path))).rejects.toThrow("--no-such-flag");
    }
  });

  it("cites settings done.toml accepts", () => {
    const rejected = (toml: string) => {
      try {
        parseConfig(toml, "/p");
        return false;
      } catch (error) {
        return String(error).includes("Unrecognized key");
      }
    };
    const settings = ofKind("setting").map((s) => SETTING.exec(s) ?? []);
    const refused = settings.filter(([, name = "", key]) => rejected(`${table(name)}${key ? `${key} = 0\n` : ""}`));
    const inBlocks = blocks.filter(({ code }) => rejected(code)).map(({ code }) => /^\[(.+)\]$/m.exec(code)?.[1]);
    expect([...inBlocks, ...refused.map(([, name]) => name)]).toEqual(PENDING.tables);
    expect(rejected("[run]\nno_such_key = 0\n")).toBe(true);
    expect(blocks.map(({ lang }) => lang)).toEqual(["toml"]);
  });
});
