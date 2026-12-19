import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { parseConfig } from "../config.js";
import { PLAIN } from "../log.js";
import { tmpDir } from "../tmp.js";
import { BUILTIN_RULES, liveness, loadRules, runEngine } from "./engine.js";
import { checkFixtures, loadFixtures } from "./fixtures.js";
import { formatCatalog, formatResult, SHOWN_PER_RULE } from "./report.js";
import type { Rule } from "./rule.js";

const TODAY = "2026-06-15";
const RULE = (id: string, extra = "") =>
  `export default { id: "${id}", type: "pattern", category: "conventions", pattern: /\\bTODO\\b/g, scold: "no ${id}", guidance: ["fix"]${extra} };\n`;

/** A project with files (`path → content`) and a done.toml. */
function project(files: Record<string, string>, toml = "[rules]\nrecommended = false\n") {
  const root = tmpDir();
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root.path, path, ".."), { recursive: true });
    writeFileSync(join(root.path, path), content);
  }
  return { root, config: parseConfig(toml, root.path) };
}

describe("the built-in rules", () => {
  it("each have fixtures, and every fixture holds", async () => {
    using dir = tmpDir();
    const config = parseConfig("", dir.path);
    const set = await loadRules(config, BUILTIN_RULES);
    expect(set.rules.length).toBeGreaterThan(5);
    const options = { requireIssue: true, include: config.rules.include };
    expect(checkFixtures(set.rules, loadFixtures(set.dirs), set.known, options)).toEqual([]);
  });
});

describe("loadRules", () => {
  it("loads the project's rules, minus skipped ones, sorted by id", async () => {
    const { root, config } = project(
      {
        "scripts/rules/b.rule.ts": RULE("b"),
        "scripts/rules/a.rule.ts": RULE("a"),
        "scripts/rules/c.rule.ts": RULE("c"),
      },
      '[rules]\nrecommended = false\nskip = [{ id = "c", reason = "#1" }]\n',
    );
    using _ = root;
    const set = await loadRules(config);
    expect(set.rules.map((r) => r.id)).toEqual(["a", "b"]);
    expect([...set.known].sort()).toEqual(["a", "b", "c"]);
    expect(set.dirs).toEqual([join(root.path, "scripts/rules")]);
  });

  it("includes the built-ins when recommended", async () => {
    const { root, config } = project({}, "");
    using _ = root;
    expect((await loadRules(config)).dirs[0]).toBe(BUILTIN_RULES);
  });

  it("refuses unknown skips, unknown categories, and invalid rules", async () => {
    const bad = project(
      { "scripts/rules/a.rule.ts": RULE("a", ', category: "vibes"') },
      '[rules]\nrecommended = false\nskip = [{ id = "zz", reason = "#1" }]\n',
    );
    using _ = bad.root;
    await expect(loadRules(bad.config)).rejects.toThrow(
      /skip names unknown rule "zz"\n.*category "vibes" is not one of architecture/,
    );
    const far = project({ "scripts/rules/a.rule.ts": RULE("a", ', warnUntil: { date: "2999-01-01", reason: "#1" }') });
    using ___ = far.root;
    await expect(loadRules(far.config)).rejects.toThrow("warnUntil 2999-01-01 is more than 90 days away");
  });

  it("leaves out a rule that fails to load, fails a full run on it, and still runs the rest", async () => {
    const { root, config } = project({
      "scripts/rules/a.rule.ts": RULE("a").replace("/g", "/"),
      "scripts/rules/b.rule.ts": "export default {",
      "scripts/rules/fixtures/b__x.ts.fixture": "// @expect 1\nb\n",
      "scripts/rules/no-todo.rule.ts": RULE("no-todo"),
      "scripts/rules/fixtures/no-todo__x.ts.fixture": "// @expect 1\nTODO\n",
      "src/a.ts": "TODO();\n",
    });
    using _ = root;
    const set = await loadRules(config);
    expect(set.rules.map((r) => r.id)).toEqual(["no-todo"]);
    const full = await runEngine(config, set, { today: TODAY });
    expect(full.violations.map((v) => v.rule.id)).toEqual(["no-todo"]);
    expect(full.problems).toHaveLength(2);
    expect(full.problems[0]).toContain("scripts/rules/a.rule.ts must `export default` a valid rule");
    expect(full.problems[0]).toContain("needs the g flag");
    expect(full.problems[1]).toContain("scripts/rules/b.rule.ts failed to load");
    const one = await runEngine(config, set, { today: TODAY, only: ["no-todo"] });
    expect(one.problems).toEqual([]);
  });
});

describe("runEngine", () => {
  const files = {
    "scripts/rules/no-todo.rule.ts": RULE("no-todo"),
    "scripts/rules/fixtures/no-todo__x.ts.fixture": "// @expect 1\nTODO\n",
    "src/a.ts": "const a = 1; // TODO later\nTODO();\n",
    "src/b.md": "TODO in prose\n",
    "gen/c.ts": "TODO();\n",
  };

  it("reports violations in the included files, skipping excluded ones and rule fixtures", async () => {
    const { root, config } = project(files, '[rules]\nrecommended = false\nexclude = ["gen/**"]\n');
    using _ = root;
    const result = await runEngine(config, await loadRules(config), { today: TODAY });
    expect(result.violations.map((v) => `${v.file}:${v.line}`)).toEqual(["src/a.ts:2"]);
    expect(result.problems).toEqual([]);
    expect(result.files).toBe(2);
  });

  it("applies [[suppression.waive]] by rule, file and line text, and reports one that waives nothing", async () => {
    const waive = (match: string, file = "src/a.ts") =>
      `[[suppression.waive]]\nrule = "no-todo"\nfile = "${file}"\nmatch = "${match}"\nreason = "generated (#1)"\n`;
    const toml = (...w: string[]) => `[rules]\nrecommended = false\nexclude = ["gen/**"]\n[suppression]\n${w.join("")}`;
    const used = project(files, toml(waive("TODO();")));
    using _ = used.root;
    const result = await runEngine(used.config, await loadRules(used.config), { today: TODAY });
    expect(result.violations).toEqual([]);
    expect(result.problems).toEqual([]);

    const stale = project(files, toml(waive("nothing like this"), waive("x", "src/gone.ts")));
    using __ = stale.root;
    const staleResult = await runEngine(stale.config, await loadRules(stale.config), { today: TODAY });
    expect(staleResult.violations).toHaveLength(1);
    expect(staleResult.problems).toEqual([
      '[[suppression.waive]] no-todo in src/a.ts ("nothing like this") waives nothing: delete it',
      "[[suppression.waive]] no-todo: src/gone.ts is not a file the rules check",
    ]);
    // A narrowed run cannot tell a missing file from one outside its paths.
    const narrowed = await runEngine(stale.config, await loadRules(stale.config), { today: TODAY, paths: ["src"] });
    expect(narrowed.problems).toEqual([
      '[[suppression.waive]] no-todo in src/a.ts ("nothing like this") waives nothing: delete it',
    ]);
  });

  it("judges the built-in rules' fixtures by the package's defaults, whatever the project sets", async () => {
    const { root, config } = project(
      { "app/a.ts": "export const a = 1;\n" },
      '[rules]\ninclude = ["app/**/*.ts"]\n[suppression]\nrequire_issue = false\n',
    );
    using _ = root;
    const result = await runEngine(config, await loadRules(config), {
      today: TODAY,
      only: ["no-as-any", "no-raw-temp"],
    });
    expect(result.problems).toEqual([]);
  });

  it("waives a whole file when a waiver gives no match", async () => {
    const toml =
      '[rules]\nrecommended = false\nexclude = ["gen/**"]\n[[suppression.waive]]\nrule = "no-todo"\nfile = "src/a.ts"\nreason = "vendored, never edited (#1)"\n';
    const { root, config } = project(files, toml);
    using _ = root;
    const result = await runEngine(config, await loadRules(config), { today: TODAY });
    expect(result.violations).toEqual([]);
    expect(result.problems).toEqual([]);
  });

  it("refuses a waiver whose reason cites no issue", () => {
    expect(() =>
      parseConfig('[[suppression.waive]]\nrule = "r"\nfile = "f"\nmatch = "m"\nreason = "because"\n', "/x"),
    ).toThrow('suppression.waive "r" in f: the reason must cite an issue');
  });

  it("lets a rule name its own files", async () => {
    const { root, config } = project({
      ...files,
      "scripts/rules/no-todo.rule.ts": RULE("no-todo", ', files: ["**/*.md"]'),
    });
    using _ = root;
    const result = await runEngine(config, await loadRules(config), { today: TODAY });
    expect(result.violations.map((v) => v.file)).toEqual(["src/b.md"]);
  });

  it("filters by rule and by path, and skips the liveness floor when it does", async () => {
    const { root, config } = project({
      ...files,
      "scripts/rules/dead.rule.ts": RULE("dead", ', files: ["nothing/**"]'),
    });
    using _ = root;
    const set = await loadRules(config);
    const full = await runEngine(config, set, { today: TODAY });
    expect(full.problems).toEqual([
      expect.stringContaining('rule "dead" inspected 0 file(s)'),
      'rule "dead" has no fixture',
    ]);
    const one = await runEngine(config, set, { today: TODAY, only: ["no-todo"], paths: ["gen/"] });
    expect(one.violations.map((v) => v.file)).toEqual(["gen/c.ts"]);
    expect(one.problems).toEqual([]);
    await expect(runEngine(config, set, { today: TODAY, only: ["nope"] })).rejects.toThrow('no rule named "nope"');
  });

  it("reports a rule before its warnUntil date as a warning", async () => {
    const { root, config } = project({
      ...files,
      "scripts/rules/no-todo.rule.ts": RULE("no-todo", ', warnUntil: { date: "2026-07-01", reason: "#5" }'),
    });
    using _ = root;
    const set = await loadRules(config);
    const early = await runEngine(config, set, { today: TODAY });
    expect([early.violations.length, early.warnings.length]).toEqual([0, 2]);
    const due = await runEngine(config, set, { today: "2026-07-01" });
    expect([due.violations.length, due.warnings.length]).toEqual([2, 0]);
  });
});

describe("liveness", () => {
  const rule = (over: Partial<Rule>): Rule =>
    ({ id: "r", category: "c", scold: "s", guidance: ["g"], type: "pattern", pattern: /x/g, ...over }) as Rule;
  it("holds rules to their floor and their anchors", () => {
    const files = new Map();
    expect(liveness([rule({})], new Map([["r", 1]]), files)).toEqual([]);
    expect(liveness([rule({ expected: 0 })], new Map(), files)).toEqual([]);
    expect(liveness([rule({ expected: 3 })], new Map([["r", 2]]), files)[0]).toContain(
      "inspected 2 file(s), fewer than its floor of 3",
    );
    expect(liveness([rule({ anchors: [() => true, () => false] })], new Map([["r", 1]]), files)).toEqual([
      'rule "r" anchor 2 matched nothing: what it guards has moved or been renamed',
    ]);
  });
});

describe("report", () => {
  const rule = {
    id: "no-todo",
    category: "conventions",
    scold: "No TODOs.",
    guidance: ["Do it now."],
    documentation: "docs/todo.md",
  } as Rule;
  const at = (n: number) => ({ rule, file: "a.ts", line: n, column: 1, snippet: "TODO" });

  it("groups violations with their fix, caps each group, and counts", () => {
    const many = Array.from({ length: SHOWN_PER_RULE + 2 }, (_, i) => at(i + 1));
    const text = formatResult(
      {
        violations: many,
        warnings: [{ ...at(1), rule: { ...rule, warnUntil: { date: "2027-01-01", reason: "#1" } } }],
        problems: ["dead rule"],
        rules: [rule],
        files: 3,
      },
      { all: false, style: PLAIN },
    );
    expect(text).toContain(`✗ no-todo (${SHOWN_PER_RULE + 2}) No TODOs.`);
    expect(text).toContain("  a.ts:1:1  TODO");
    expect(text).toContain("  … and 2 more (--all)");
    expect(text).toContain("  → Do it now.\n  docs/todo.md");
    expect(text).toContain("⚠ no-todo (1, blocks from 2027-01-01) No TODOs.");
    expect(text).toContain("✗ the rules themselves:\n  dead rule");
    expect(text.split("\n").at(-1)).toBe(
      `1 rules over 3 files: ${SHOWN_PER_RULE + 2} violation(s), 1 warning(s), 1 problem(s)`,
    );
    const all = formatResult(
      { violations: many, warnings: [], problems: [], rules: [rule], files: 3 },
      { all: true, style: PLAIN },
    );
    expect(all).not.toContain("more (--all)");
    expect(all.split("\n").at(-1)).toBe(`1 rules over 3 files: ${SHOWN_PER_RULE + 2} violation(s)`);
  });

  it("lists rules by category", () => {
    const text = formatCatalog([rule], { architecture: "where code lives", conventions: "style" }, PLAIN);
    expect(text.split("\n")).toEqual([
      "conventions — style",
      `  ${"no-todo".padEnd(32)} No TODOs.`,
      "1 rules. Run one: doing-it-wrong --rule <id>",
    ]);
  });
});

describe("rules that use the tree and the graph", () => {
  const ASTRULE = `export default { id: "no-default-class", type: "check", category: "conventions", ast: true, scold: "s", guidance: ["g"],
    check(ctx) {
      for (const node of ctx.ast().program.body) if (node.type === "ExportDefaultDeclaration" && node.declaration.type === "ClassDeclaration") ctx.violated(node.loc.start.line, node.loc.start.column + 1, "class");
      return ctx.checked();
    } };\n`;

  it.each(["typescript", "oxc"])("give the same answers with the %s parser", async (parser) => {
    const { root, config } = project(
      {
        "scripts/rules/no-default-class.rule.ts": ASTRULE,
        "scripts/rules/fixtures/no-default-class__a.ts.fixture": "// @expect 1\nexport default class A {}\n",
        "src/a.ts": 'import "./b";\nexport default class A {}\n',
        "src/b.ts": 'import "./a";\n',
        "src/c.ts": "export default 1;\n",
      },
      `[rules]\nrecommended = false\nparser = "${parser}"\n`,
    );
    using _ = root;
    const result = await runEngine(config, await loadRules(config), { today: TODAY });
    expect(result.violations.map((v) => `${v.file}:${v.line}`)).toEqual(["src/a.ts:2"]);
    expect(result.problems).toEqual([]);
  });

  it("reports an import cycle once, at the import in its first file", async () => {
    const { root, config } = project(
      { "src/a.ts": 'import "./b";\n', "src/b.ts": 'const x = 1;\nimport "./a";\n', "src/c.ts": "export {};\n" },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    const set = await loadRules(config);
    const result = await runEngine(config, set, { today: TODAY, only: ["no-import-cycles"] });
    expect(result.violations.map((v) => `${v.file}:${v.line}:${v.column} ${v.snippet}`)).toEqual([
      'src/a.ts:1:8 src/a.ts → src/b.ts → src/a.ts  import "./b";',
    ]);
  });

  it("reports a rule that throws, or cannot parse a file, as a problem naming both", async () => {
    const { root, config } = project({
      "scripts/rules/no-default-class.rule.ts": ASTRULE,
      "scripts/rules/fixtures/no-default-class__a.ts.fixture": "// @expect 1\nexport default class A {}\n",
      "scripts/rules/boom.rule.ts":
        'export default { id: "boom", type: "check", category: "conventions", scold: "s", guidance: ["g"], check() { throw new Error("kaboom"); } };\n',
      "scripts/rules/fixtures/boom__a.ts.fixture": "// @expect 1\nx\n",
      "src/bad.ts": "const = ;\n",
    });
    using _ = root;
    const result = await runEngine(config, await loadRules(config), { today: TODAY });
    expect(result.problems).toEqual([
      'rule "boom" failed on scripts/rules/boom.rule.ts: kaboom (and 2 more file(s))',
      expect.stringMatching(/^rule "no-default-class" failed on src\/bad\.ts: src\/bad\.ts:1:\d+: /),
      expect.stringContaining('rule "boom" inspected 0 file(s)'),
      expect.stringMatching(/boom__a\.ts\.fixture: rule "boom" threw: kaboom$/),
    ]);
  });

  it("refuses ctx.ast() from a rule that did not declare ast: true", async () => {
    const sneaky = ASTRULE.replace("ast: true, ", "");
    const { root, config } = project({
      "scripts/rules/no-default-class.rule.ts": sneaky,
      "scripts/rules/fixtures/no-default-class__a.ts.fixture": "export {};\n",
      "src/a.ts": "export {};\n",
    });
    using _ = root;
    const result = await runEngine(config, await loadRules(config), { today: TODAY });
    expect(result.problems[0]).toContain("must set `ast: true`");
  });
});
