import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { z } from "zod";

import { parseReviewArgs } from "../../scripts/review-pr.js";
import { init } from "../../src/cli/init.js";
import { reviewStatus } from "../../src/cli/review-status.js";
import { parseConfig } from "../../src/config.js";
import { recordingLogger } from "../../src/testing.js";
import { CHECKS } from "./protect.js";

/**
 * The skill says what this repository does, so what it names has to be here. Every code span is one of the kinds
 * below or listed in `OTHER`, and every file the setup copies exists.
 */

const ROOT = join(import.meta.dir, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const starter = (name: string) => read(`skills/zero-backlog/starter/${name}`);

const text = read("skills/zero-backlog/SKILL.md");
const [, frontMatter = "", body = ""] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? [];
const FENCE = /^ *```\w*\n([\s\S]*?)^ *```$/gm;
const code = [...body.matchAll(FENCE)].map((m) => m[1] ?? "").join("\n");
const spans = [
  ...new Set([...body.replace(FENCE, "").matchAll(/`([^`]+)`/g)].map((m) => (m[1] ?? "").replace(/\s+/g, " "))),
];

/** Names of the new repository, of GitHub and of other tools. */
const OTHER = [
  "https://github.com/theshadow27/am-i-done",
  "$AID",
  "main",
  "bun install",
  "init",
  "include",
  '["src", "scripts"]',
  "ignorePatterns",
  "coverage = true",
  "<...>",
  "TODO",
  "gate",
  "review-status",
  "decide",
  "VERDICT: PASS",
  "VERDICT: CHANGES_REQUESTED",
  "BLOCKED",
  "BEHIND",
  "gh pr view <n> --json mergeStateStatus",
  "gh issue list",
  "gh pr list",
];
const COMMANDS = [
  "bun run am-i-done",
  "CI=true bun run am-i-done",
  "bunx --no-install am-i-done review-status <n>",
  "gh workflow run review-status.yml -f pr=<n>",
];
const SETTING = /^\[([\w.-]+)\]$/;
const PATH = /^(?:[\w.-]+\/)+[\w.-]*$|^[\w-]+\.(?:md|json|toml)$/;
/** A module of the package, which the new project names in its bunfig.toml. */
const MODULE = "am-i-done/tmp/preload";

/** `a/{b,c}.ts` as the shell expands it. */
const expand = (word: string): string[] => {
  const [, before = "", list = "", after = ""] = /^(.*?)\{([^}]*)\}(.*)$/.exec(word) ?? [];
  return list === "" ? [word] : list.split(",").map((one) => before + one + after);
};

const io = () => ({ cwd: ROOT, env: {}, console: recordingLogger(), isTTY: false });

const tsconfig = z.object({ compilerOptions: z.record(z.string(), z.unknown()) });
const workflow = z.object({
  name: z.string(),
  permissions: z.unknown(),
  jobs: z.record(
    z.string(),
    z.object({
      name: z.string().optional(),
      steps: z.array(z.object({ uses: z.string().optional(), run: z.string().optional() })),
    }),
  ),
});
const uses = (yaml: string) => [...yaml.matchAll(/uses: (.*)$/gm)].map((m) => m[1] ?? "");

describe("the zero-backlog skill", () => {
  it("has front matter with its directory's name and says when to use it", () => {
    const meta = z
      .strictObject({ name: z.string(), description: z.string().max(1024) })
      .parse(Bun.YAML.parse(frontMatter));
    expect(meta.name).toBe(basename(import.meta.dir));
    expect(meta.description).toContain("Use when ");
    expect(text.split("\n").length).toBeLessThan(150);
  });

  it("names nothing these specs do not check", () => {
    const known = (s: string) => [...OTHER, ...COMMANDS, MODULE].includes(s) || SETTING.test(s) || PATH.test(s);
    for (const span of spans) expect({ span, checked: known(span) }).toEqual({ span, checked: true });
    expect(spans).toEqual(expect.arrayContaining([...OTHER, ...COMMANDS, MODULE]));
  });

  it("names files that exist, in prose and in commands", () => {
    const inProse = spans.filter((s) => PATH.test(s) && s !== MODULE);
    const copied = [...code.matchAll(/(?:"\$AID"|node_modules\/am-i-done)\/(\S+)/g)].flatMap((m) => expand(m[1] ?? ""));
    const run = [...code.matchAll(/^bun (\S+\.ts)/gm)].map((m) => m[1] ?? "");
    expect(inProse).toContain("docs/bootstrap.md");
    expect(copied.length).toBeGreaterThan(12);
    expect(run).toContain("skills/zero-backlog/protect.ts");
    const there = (path: string) =>
      path.includes("*") ? !new Bun.Glob(path).scanSync({ cwd: ROOT }).next().done : existsSync(join(ROOT, path));
    for (const path of [...inProse, ...copied, ...run])
      expect({ path, exists: there(path) }).toEqual({ path, exists: true });
  });

  it("links only to this repository's pull requests", () => {
    const urls = [...body.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1] ?? "");
    expect(urls).not.toBeEmpty();
    for (const url of urls) expect(url).toMatch(/^https:\/\/github\.com\/theshadow27\/am-i-done\/pull\/\d+$/);
  });

  it("names sections and scripts that are there", () => {
    expect(read("CLAUDE.md")).toContain("\n## Review and merge\n");
    expect(starter("CLAUDE.md")).toContain("\n## Review and merge\n");
    expect(read(".github/ISSUE_TEMPLATE/bug.yml")).toContain("label: Done when");
    expect(read("package.json")).toContain('"review-pr":');
    expect(read("README.md")).toContain("**A merge gate.**");
    const [pin = "none"] = /"packageManager": "[^"]+"/.exec(code) ?? [];
    expect(read("package.json")).toContain(pin);
  });

  it("gives commands with flags they accept", async () => {
    const [, flags = ""] = /am-i-done init (.*)$/m.exec(code) ?? [];
    expect(flags).not.toBe("");
    expect(await init([...flags.split(" "), "--help"], io())).toBe(0);
    expect(await reviewStatus(["1", "--help"], io())).toBe(0);
    const reviews = [...code.matchAll(/review-pr (<n> [^#\n]*)/g)].map((m) => (m[1] ?? "").trim());
    expect(reviews).toHaveLength(2);
    for (const args of reviews) {
      const argv = args.replace("<owner/name>", "example/repo").replaceAll("<n>", "1").replace("<file>", "r.md");
      expect(parseReviewArgs(argv.replace("<name>", "someone").split(" "))).toBeDefined();
    }
  });

  it("names settings done.toml accepts", () => {
    const named = spans.flatMap((s) => SETTING.exec(s)?.[1] ?? []);
    expect(named).toEqual(expect.arrayContaining(["stages.fail-first", "tests.integration"]));
    for (const name of named)
      expect(() =>
        parseConfig(`[${name}]\n${name.startsWith("tests.") ? 'files = ["**"]\n' : ""}`, "/p"),
      ).not.toThrow();
  });
});

describe("what a new repository starts from", () => {
  it("has a done.toml that loads, also with what is commented out", () => {
    const config = parseConfig(starter("done.toml"), "/p");
    expect(config.review.checks).toEqual(["gate"]);
    const all = parseConfig(starter("done.toml").replace(/^# (\[|files|enabled|mode)/gm, "$1"), "/p");
    expect([all.tests.unit?.io_fence, all.tests.integration?.files]).toEqual([true, ["**/*.int.spec.ts"]]);
    expect(all.stages["fail-first"].enabled).toBe(true);
  });

  it("has a CI job that the gate and the protection name, with the actions this repository pins", () => {
    const ci = workflow.parse(Bun.YAML.parse(starter("ci.yml")));
    expect(CHECKS).toEqual([...Object.keys(ci.jobs), "review-status"]);
    expect(ci.jobs["gate"]?.name).toBeUndefined();
    expect(ci.permissions).toEqual({ contents: "read" });
    expect(ci.jobs["gate"]?.steps.at(-1)?.run).toBe("bun run am-i-done");
    expect(read("templates/workflows/review-status.yml")).toContain(`workflows: [${ci.name}, `);
    const ours = uses(read(".github/workflows/ci.yml"));
    const theirs = uses(starter("ci.yml"));
    expect(theirs).toHaveLength(2);
    expect(ours).toEqual(expect.arrayContaining(theirs));
  });

  it("has the review rules of this repository", () => {
    const rules = (path: string) =>
      (/\n## Review and merge\n([\s\S]*?)\n## /.exec(read(path))?.[1] ?? "").split("\n- ");
    const ours = rules("CLAUDE.md");
    const same = rules("skills/zero-backlog/starter/CLAUDE.md").filter((rule) => ours.includes(rule));
    expect(same).toHaveLength(4);
  });

  it("copies a tsconfig as strict as TypeScript gets", () => {
    const { compilerOptions } = tsconfig.parse(JSON.parse(read("tsconfig.json")));
    expect(compilerOptions).toMatchObject({ strict: true, noUncheckedIndexedAccess: true });
  });
});
