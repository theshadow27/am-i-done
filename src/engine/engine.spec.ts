import { describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { parseConfig } from "../config.js";
import { PLAIN } from "../log.js";
import { tmpDir } from "../tmp.js";
import { type Ast, loadParser, type Parser } from "./ast.js";
import { BUILTIN_RULES, liveness, loadRules, runEngine } from "./engine.js";
import { importScans, resetImportScans } from "./files.js";
import { checkFixtures, loadFixtures } from "./fixtures.js";
import { graphCacheStats, resetGraphCacheStats } from "./graph-cache.js";
import { formatCatalog, formatResult, SHOWN_PER_RULE } from "./report.js";
import type { CheckRule, Rule } from "./rule.js";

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
  it.each(["typescript", "oxc"] satisfies Parser[])(
    "each have fixtures, and every fixture holds under %s",
    async (parser) => {
      using dir = tmpDir();
      // Every class, so the rules that exist only for one are held to their fixtures too.
      const config = parseConfig('[tests.unit]\nfiles = ["**/*.spec.ts"]\n', dir.path);
      const set = await loadRules(config, BUILTIN_RULES);
      expect(set.rules.map((r) => r.id)).toContain("no-spawn-in-unit-tests");
      await loadParser(parser);
      const options = { requireIssue: true, include: config.rules.include, parser };
      expect(checkFixtures(set.rules, loadFixtures(set.dirs), set.known, options)).toEqual([]);
    },
  );
});

describe("loadRules", () => {
  it("leaves a class's built-in rule out until the class is configured", async () => {
    const files = { "src/a.spec.ts": 'Bun.spawn(["ls"]);\n' };
    const unit = '[tests.unit]\nfiles = ["src/**"]\n';
    for (const [toml, listed] of [
      ["", false],
      ['[tests.e2e]\nfiles = ["src/**"]\n', false],
      [unit, true],
    ] as const) {
      const { root, config } = project(files, toml);
      using _ = root;
      const set = await loadRules(config);
      expect(set.rules.some((r) => r.id === "no-spawn-in-unit-tests")).toBe(listed);
      const { violations } = await runEngine(config, set, { today: TODAY });
      expect(violations.map((v) => v.rule.id)).toEqual(listed ? ["no-spawn-in-unit-tests"] : []);
    }
  });

  it("holds a class's rule to the specs its stage runs", async () => {
    const spawn = 'Bun.spawn(["ls"]);\n';
    const { root, config } = project(
      {
        "bunfig.toml": '[test]\nroot = "src"\npathIgnorePatterns = ["src/browser"]\n',
        "src/a.spec.ts": spawn,
        "src/browser/b.spec.ts": spawn,
        "tools/c.spec.ts": spawn,
        "src/.hidden/d.spec.ts": spawn,
      },
      '[tests.unit]\nfiles = ["**"]\n',
    );
    using _ = root;
    const only = { today: TODAY, only: ["no-spawn-in-unit-tests"] };
    const { violations } = await runEngine(config, await loadRules(config), only);
    expect(violations.map((v) => v.file)).toEqual(["src/a.spec.ts"]);
  });

  it("flags a helper the rules themselves never load, by path and by alias", async () => {
    const { root, config } = project(
      {
        "package.json": '{ "name": "p" }',
        "tsconfig.json": '{ "compilerOptions": { "paths": { "@t/*": ["./gen/*"] } } }',
        "gen/run.ts": "export const run = 1;\n",
        "gen/other.ts": "export const other = 1;\n",
        "src/a.spec.ts":
          'import { run } from "../gen/run";\nimport { run as r } from "@t/run";\nimport { other } from "../gen/other";\nimport { x } from "../gen";\nconsole.log(run, r, other, x);\n',
      },
      '[rules]\nexclude = ["gen/**"]\n[tests.unit]\nfiles = ["src/**"]\nrules.no-spawn-in-unit-tests.helpers = ["gen/run.ts"]\n',
    );
    using _ = root;
    const only = { today: TODAY, only: ["no-spawn-in-unit-tests"] };
    const { violations } = await runEngine(config, await loadRules(config), only);
    expect(violations.map((v) => v.line)).toEqual([1, 2]);
  });

  it("refuses a project rule for a class done.toml does not have", async () => {
    const files = { "scripts/rules/a.rule.ts": RULE("a", ', testClass: "e2e"') };
    const missing = project(files);
    using _ = missing.root;
    await expect(loadRules(missing.config)).rejects.toThrow(
      'scripts/rules/a.rule.ts: testClass "e2e", but done.toml has no [tests.e2e]',
    );
    const present = project(files, '[rules]\nrecommended = false\n[tests.e2e]\nfiles = ["e2e/**"]\n');
    using __ = present.root;
    expect((await loadRules(present.config)).rules.map((r) => r.id)).toEqual(["a"]);
  });

  it("shows a rule the configured classes, and no other setting under [tests]", async () => {
    const seen: string[][] = [];
    const rule: Rule = {
      id: "classes",
      type: "check",
      category: "conventions",
      scold: "no",
      guidance: ["fix"],
      check(ctx) {
        seen.push(Object.keys(ctx.testClasses));
        return ctx.checked();
      },
    };
    for (const classes of ["", '[tests.unit]\nfiles = ["src/**"]\n[tests.e2e]\nfiles = ["e2e/**"]\n']) {
      const { root, config } = project({ "src/a.ts": "" }, `[tests]\nslow_file_ms = 3000\n${classes}`);
      using _ = root;
      await runEngine(config, { ...(await loadRules(config)), rules: [rule] }, { today: TODAY });
    }
    expect(seen).toEqual([[], ["unit", "e2e"]]);
  });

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
        problems: ["dead rule\n  scold: missing"],
        rules: [rule],
        files: 3,
        timings: [],
      },
      { all: false, style: PLAIN },
    );
    expect(text).toContain(`✗ no-todo (${SHOWN_PER_RULE + 2}) No TODOs.`);
    expect(text).toContain("  a.ts:1:1  TODO");
    expect(text).toContain("  … and 2 more (--all)");
    expect(text).toContain("  → Do it now.\n  docs/todo.md");
    expect(text).toContain("⚠ no-todo (1, blocks from 2027-01-01) No TODOs.");
    expect(text).toContain("✗ the rules themselves:\n  ✗ dead rule\n  ✗   scold: missing");
    expect(text.split("\n").at(-1)).toBe(
      `1 rules over 3 files: ${SHOWN_PER_RULE + 2} violation(s), 1 warning(s), 1 problem(s)`,
    );
    const all = formatResult(
      { violations: many, warnings: [], problems: [], rules: [rule], files: 3, timings: [] },
      { all: true, style: PLAIN },
    );
    expect(all).not.toContain("more (--all)");
    expect(all.split("\n").at(-1)).toBe(`1 rules over 3 files: ${SHOWN_PER_RULE + 2} violation(s)`);
  });

  it("prints timings when asked, and names a rule over the budget", () => {
    const timing = {
      id: "no-todo",
      ms: 12,
      visited: 3,
      checked: 2,
      slowest: [{ path: "a.ts", ms: 8 }],
    };
    const result = {
      violations: [],
      warnings: [],
      problems: [],
      rules: [rule],
      files: 3,
      timings: [timing, { id: "other", ms: 40, visited: 1, checked: 1, slowest: [] }],
    };
    const timed = formatResult(result, { all: false, style: PLAIN, timings: true });
    expect(timed).toContain("rule timings (slowest first):");
    expect(timed).toContain("other");
    expect(timed).toContain("3 visited, 2 checked");
    const slow = formatResult(result, { all: false, style: PLAIN, slowRuleMs: 20 });
    expect(slow).toContain('rule "other" took 40ms (budget 20ms)');
    expect(slow).not.toContain("slowest files:");
    expect(slow).toContain("rule timings (slowest first):");
    const quiet = formatResult(result, { all: false, style: PLAIN, slowRuleMs: 0 });
    expect(quiet).not.toContain("rule timings");
    expect(quiet).not.toContain("took");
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

  it("parses a file once for every rule and lets its tree go before the next file, reporting by rule", async () => {
    const paths = ["src/a.ts", "src/b.ts", "src/c.ts"];
    const { root, config } = project(Object.fromEntries(paths.map((path) => [path, "export {};\n"])));
    using _ = root;
    const trees = new Map<string, Set<Ast>>();
    const again = new Map<string, Set<Ast>>();
    const add = (to: Map<string, Set<Ast>>, path: string, tree: Ast) =>
      to.set(path, (to.get(path) ?? new Set()).add(tree));
    const rule = (id: string, look: (ctx: Parameters<CheckRule["check"]>[0]) => void): Rule => ({
      ...{ id, type: "check", category: "conventions", ast: true, scold: "s", guidance: ["g"] },
      check(ctx) {
        add(trees, ctx.file.relativePath, ctx.ast());
        look(ctx);
        ctx.violated(1, 1, id);
        return ctx.checked();
      },
    });
    // A tree still held is what asking for an earlier file by path would give back.
    const looksBack = rule("b", (ctx) => {
      for (const path of paths.slice(0, paths.indexOf(ctx.file.relativePath))) add(again, path, ctx.ast(path));
    });
    const rules = [rule("a", () => {}), looksBack];
    const set = { rules, dirs: [], known: new Set(["a", "b"]), builtin: new Set<string>(), failed: [] };
    const { violations } = await runEngine(config, set, { today: TODAY });
    expect(paths.map((path) => trees.get(path)?.size)).toEqual([1, 1, 1]);
    const held = paths.filter((path) => [...(again.get(path) ?? [])].some((tree) => trees.get(path)?.has(tree)));
    expect(held).toEqual([]);
    // Asked for by path from two files, and parsed for that once.
    expect(again.get("src/a.ts")?.size).toBe(1);
    expect(violations.map((v) => `${v.rule.id} ${v.file}`)).toEqual(
      ["a", "b"].flatMap((id) => paths.map((path) => `${id} ${path}`)),
    );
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

  it("reports a cycle whose first file starts with a #! line", async () => {
    const { root, config } = project(
      { "src/a.ts": '#!/usr/bin/env bun\nimport "./b";\n', "src/b.ts": 'import "./a";\n' },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    const result = await runEngine(config, await loadRules(config), { today: TODAY, only: ["no-import-cycles"] });
    expect(result.violations.map((v) => `${v.file}:${v.line}:${v.column} ${v.snippet}`)).toEqual([
      'src/a.ts:2:8 src/a.ts → src/b.ts → src/a.ts  import "./b";',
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

describe("rule timings and the graph cache", () => {
  it("records wall time, files visited and files checked for each rule", async () => {
    const { root, config } = project({
      "scripts/rules/no-todo.rule.ts": RULE("no-todo"),
      "scripts/rules/fixtures/no-todo__x.ts.fixture": "// @expect 1\nTODO\n",
      "src/a.ts": "const a = 1;\n",
      "src/b.ts": "const b = 2;\n",
    });
    using _ = root;
    const result = await runEngine(config, await loadRules(config), { today: TODAY });
    expect(result.timings).toHaveLength(1);
    expect(result.timings[0]).toMatchObject({ id: "no-todo", visited: 3, checked: 3 });
    expect(result.timings[0]?.ms).toBeGreaterThanOrEqual(0);
    expect(result.timings[0]?.slowest.length).toBeGreaterThan(0);
  });

  it("names a planted slow rule even when the run passes", async () => {
    const { root, config } = project(
      {
        "scripts/rules/slow-rule.rule.ts":
          'export default { id: "slow-rule", type: "check", category: "conventions", scold: "slow", guidance: ["go"], check(ctx) { Bun.sleepSync(25); if (ctx.file.relativePath.endsWith("hit.ts")) ctx.violated(1, 1, "hit"); return ctx.checked(); } };\n',
        "scripts/rules/fixtures/slow-rule__a.ts.fixture": "// @expect 1\n// @path src/hit.ts\nexport {};\n",
        "src/a.ts": "export {};\n",
      },
      "[rules]\nrecommended = false\nslowRuleMs = 10\n",
    );
    using _ = root;
    const result = await runEngine(config, await loadRules(config), { today: TODAY });
    expect(result.problems).toEqual([]);
    expect(result.violations).toEqual([]);
    const slow = result.timings.find((t) => t.id === "slow-rule");
    expect(slow?.ms).toBeGreaterThan(10);
    const text = formatResult(result, { all: false, style: PLAIN, slowRuleMs: 10 });
    expect(text).toContain('rule "slow-rule" took');
    expect(text).toContain("slowest files:");
  });

  it("does not re-parse the import graph on a second run over an unchanged tree", async () => {
    const { root, config } = project(
      { "src/a.ts": 'import "./b";\n', "src/b.ts": 'import "./a";\n', "src/c.ts": "export {};\n" },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    const set = await loadRules(config);
    resetGraphCacheStats();
    resetImportScans();
    const first = await runEngine(config, set, { today: TODAY, only: ["no-import-cycles"] });
    expect(first.violations).toHaveLength(1);
    expect(graphCacheStats.parsed).toBeGreaterThan(0);
    expect(importScans()).toBeGreaterThan(0);
    resetGraphCacheStats();
    const second = await runEngine(config, set, { today: TODAY, only: ["no-import-cycles"] });
    expect(second.violations.map((v) => v.file)).toEqual(first.violations.map((v) => v.file));
    expect(graphCacheStats.parsed).toBe(0);
    expect(graphCacheStats.reusedImports).toBeGreaterThan(0);
    expect(graphCacheStats.resolved).toBeGreaterThan(0);
  });

  it("re-parses only the file that changed, and still finds a cycle the edit introduced", async () => {
    const { root, config } = project(
      { "src/a.ts": 'import "./b";\n', "src/b.ts": "export {};\n" },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    const set = await loadRules(config);
    await runEngine(config, set, { today: TODAY, only: ["no-import-cycles"] });
    writeFileSync(join(root.path, "src/b.ts"), 'import "./a";\n');
    resetGraphCacheStats();
    const again = await runEngine(config, set, { today: TODAY, only: ["no-import-cycles"] });
    expect(again.violations).toHaveLength(1);
    expect(graphCacheStats.parsed).toBe(1);
  });

  it("invalidates the cache when tsconfig.base.json changes through extends, and then finds the new cycle", async () => {
    const { root, config } = project(
      {
        "tsconfig.json": '{ "extends": "./tsconfig.base.json" }\n',
        "tsconfig.base.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["./src/other/*"] } } }\n',
        "src/a.ts": 'import "@lib/b";\n',
        "src/lib/b.ts": 'import "../a";\n',
        "src/other/b.ts": "export {};\n",
      },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    const set = await loadRules(config);
    const first = await runEngine(config, set, { today: TODAY, only: ["no-import-cycles"] });
    expect(first.violations).toEqual([]);
    writeFileSync(
      join(root.path, "tsconfig.base.json"),
      '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["./src/lib/*"] } } }\n',
    );
    // Bun caches tsconfig for the life of the process; a later run is a new process, as a user would run.
    const warm = Bun.spawnSync(
      ["bun", join(import.meta.dir, "../../bin/doing-it-wrong.ts"), "--rule", "no-import-cycles"],
      { cwd: root.path, env: { PATH: process.env["PATH"] }, stdout: "pipe", stderr: "pipe" },
    );
    expect(warm.exitCode).toBe(1);
    expect(warm.stdout.toString() + warm.stderr.toString()).toContain("import each other");
  });

  const warmCycles = (root: string, extra: string[] = []) =>
    Bun.spawnSync(
      ["bun", ...extra, join(import.meta.dir, "../../bin/doing-it-wrong.ts"), "--rule", "no-import-cycles"],
      {
        cwd: root,
        env: { PATH: process.env["PATH"] },
        stdout: "pipe",
        stderr: "pipe",
      },
    );

  it("does not crash when tsconfig extends a directory", async () => {
    const { root, config } = project(
      {
        "tsconfig.json": '{ "extends": "./cfg" }\n',
        "cfg/tsconfig.json": "{}\n",
        "src/a.ts": "export {};\n",
      },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    const result = await runEngine(config, await loadRules(config), { today: TODAY, only: ["no-import-cycles"] });
    expect(result.problems).toEqual([]);
  });

  it("invalidates the cache when a non-tsconfig extends target changes, and then finds the new cycle", async () => {
    const { root, config } = project(
      {
        "tsconfig.json": '{ "extends": "./middle.json" }\n',
        "middle.json": '{ "extends": "./base.json" }\n',
        "base.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["./src/other/*"] } } }\n',
        "src/a.ts": 'import "@lib/b";\n',
        "src/lib/b.ts": 'import "../a";\n',
        "src/other/b.ts": "export {};\n",
      },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    expect(
      (await runEngine(config, await loadRules(config), { today: TODAY, only: ["no-import-cycles"] })).violations,
    ).toEqual([]);
    writeFileSync(
      join(root.path, "base.json"),
      '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["./src/lib/*"] } } }\n',
    );
    const warm = warmCycles(root.path);
    expect(warm.exitCode).toBe(1);
    expect(warm.stdout.toString() + warm.stderr.toString()).toContain("import each other");
  });

  it("invalidates the cache when a gitignored tsconfig.json changes, and then finds the new cycle", async () => {
    const { root, config } = project(
      {
        "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["./src/other/*"] } } }\n',
        ".gitignore": "tsconfig.json\n.am-i-done/\n",
        "src/a.ts": 'import "@lib/b";\n',
        "src/lib/b.ts": 'import "../a";\n',
        "src/other/b.ts": "export {};\n",
      },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    Bun.spawnSync(["git", "init", "-q"], { cwd: root.path, env: { PATH: process.env["PATH"] } });
    expect(
      (await runEngine(config, await loadRules(config), { today: TODAY, only: ["no-import-cycles"] })).violations,
    ).toEqual([]);
    writeFileSync(
      join(root.path, "tsconfig.json"),
      '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["./src/lib/*"] } } }\n',
    );
    const warm = warmCycles(root.path);
    expect(warm.exitCode).toBe(1);
    expect(warm.stdout.toString() + warm.stderr.toString()).toContain("import each other");
  });

  it("invalidates the cache when a nested node_modules link is retargeted, and then finds the new cycle", async () => {
    const { root, config } = project(
      {
        "app/src/a.ts": 'import "lib";\n',
        "pkg-a/package.json": '{ "name": "lib", "main": "./index.ts" }\n',
        "pkg-a/index.ts": "export {};\n",
        "pkg-b/package.json": '{ "name": "lib", "main": "./index.ts" }\n',
        "pkg-b/index.ts": 'import "../app/src/a";\n',
      },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    mkdirSync(join(root.path, "app/node_modules"), { recursive: true });
    symlinkSync(join(root.path, "pkg-a"), join(root.path, "app/node_modules/lib"));
    expect(
      (await runEngine(config, await loadRules(config), { today: TODAY, only: ["no-import-cycles"] })).violations,
    ).toEqual([]);
    unlinkSync(join(root.path, "app/node_modules/lib"));
    symlinkSync(join(root.path, "pkg-b"), join(root.path, "app/node_modules/lib"));
    const warm = warmCycles(root.path);
    expect(warm.exitCode).toBe(1);
    expect(warm.stdout.toString() + warm.stderr.toString()).toContain("import each other");
  });

  it("does not reuse edges resolved under different --conditions", async () => {
    const { root, config } = project(
      {
        "vendor/lib/package.json":
          '{ "name": "lib", "exports": { ".": { "custom": "./custom.ts", "default": "./default.ts" } } }\n',
        "vendor/lib/default.ts": "export {};\n",
        "vendor/lib/custom.ts": 'import "../../src/a";\n',
        "src/a.ts": 'import "lib";\n',
      },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    mkdirSync(join(root.path, "node_modules"), { recursive: true });
    symlinkSync(join(root.path, "vendor/lib"), join(root.path, "node_modules/lib"));
    expect(
      (await runEngine(config, await loadRules(config), { today: TODAY, only: ["no-import-cycles"] })).violations,
    ).toEqual([]);
    const warm = warmCycles(root.path, ["--conditions=custom"]);
    expect(warm.exitCode).toBe(1);
    expect(warm.stdout.toString() + warm.stderr.toString()).toContain("import each other");
  });

  it("finishes when workspace packages link to each other", async () => {
    const { root, config } = project(
      {
        "packages/a/package.json": '{ "name": "a" }\n',
        "packages/b/package.json": '{ "name": "b" }\n',
        "packages/c/package.json": '{ "name": "c" }\n',
        "src/a.ts": "export {};\n",
      },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    for (const [from, to] of [
      ["a", "b"],
      ["a", "c"],
      ["b", "a"],
      ["b", "c"],
      ["c", "a"],
      ["c", "b"],
    ] as const) {
      mkdirSync(join(root.path, "packages", from, "node_modules"), { recursive: true });
      symlinkSync(join(root.path, "packages", to), join(root.path, "packages", from, "node_modules", to));
    }
    const started = Date.now();
    const result = await runEngine(config, await loadRules(config), { today: TODAY, only: ["no-import-cycles"] });
    expect(result.problems).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("finds a cycle after a symlinked node_modules is retargeted", async () => {
    const { root, config } = project(
      {
        "store-a/lib/package.json": '{ "name": "lib", "main": "./index.ts" }\n',
        "store-a/lib/index.ts": "export {};\n",
        "store-b/lib/package.json": '{ "name": "lib", "main": "./index.ts" }\n',
        "store-b/lib/index.ts": 'import "../../src/a";\n',
        "src/a.ts": 'import "lib";\n',
      },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    symlinkSync(join(root.path, "store-a"), join(root.path, "node_modules"));
    expect(
      (await runEngine(config, await loadRules(config), { today: TODAY, only: ["no-import-cycles"] })).violations,
    ).toEqual([]);
    unlinkSync(join(root.path, "node_modules"));
    symlinkSync(join(root.path, "store-b"), join(root.path, "node_modules"));
    const warm = warmCycles(root.path);
    expect(warm.exitCode).toBe(1);
    expect(warm.stderr.toString() + warm.stdout.toString()).toContain("import each other");
  });

  it("finds a cycle after an installed package manifest changes", async () => {
    const { root, config } = project(
      {
        "vendor/lib/package.json": '{ "name": "lib", "main": "./ok.ts" }\n',
        "vendor/lib/ok.ts": "export {};\n",
        "vendor/lib/cycle.ts": 'import "../../src/a";\n',
        "src/a.ts": 'import "lib";\n',
      },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    mkdirSync(join(root.path, "node_modules"), { recursive: true });
    symlinkSync(join(root.path, "vendor/lib"), join(root.path, "node_modules/lib"));
    expect(
      (await runEngine(config, await loadRules(config), { today: TODAY, only: ["no-import-cycles"] })).violations,
    ).toEqual([]);
    writeFileSync(join(root.path, "vendor/lib/package.json"), '{ "name": "lib", "main": "./cycle.ts" }\n');
    const warm = warmCycles(root.path);
    expect(warm.exitCode).toBe(1);
    expect(warm.stderr.toString() + warm.stdout.toString()).toContain("import each other");
  });

  it("finds a cycle after a gitignored resolution target is removed", async () => {
    const { root, config } = project(
      {
        "tsconfig.json":
          '{ "compilerOptions": { "baseUrl": ".", "paths": { "lib": ["./shadow.ts", "./src/b.ts"] } } }\n',
        ".gitignore": "shadow.ts\n.am-i-done/\n",
        "shadow.ts": "export {};\n",
        "src/b.ts": 'import "./a";\n',
        "src/a.ts": 'import "lib";\n',
      },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    Bun.spawnSync(["git", "init", "-q"], { cwd: root.path, env: { PATH: process.env["PATH"] } });
    expect(
      (await runEngine(config, await loadRules(config), { today: TODAY, only: ["no-import-cycles"] })).violations,
    ).toEqual([]);
    unlinkSync(join(root.path, "shadow.ts"));
    const warm = warmCycles(root.path);
    expect(warm.exitCode).toBe(1);
    expect(warm.stderr.toString() + warm.stdout.toString()).toContain("import each other");
  });

  it("finds a cycle after a parent tsconfig.json changes, and after a BOM-prefixed extends target changes", async () => {
    const parent = tmpDir("parent-");
    using _parent = parent;
    const root = join(parent.path, "proj");
    mkdirSync(join(root, "src/lib"), { recursive: true });
    mkdirSync(join(root, "src/other"), { recursive: true });
    writeFileSync(
      join(parent.path, "tsconfig.json"),
      '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["./proj/src/other/*"] } } }\n',
    );
    writeFileSync(
      join(root, "done.toml"),
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    writeFileSync(join(root, "src/a.ts"), 'import "@lib/b";\n');
    writeFileSync(join(root, "src/lib/b.ts"), 'import "../a";\n');
    writeFileSync(join(root, "src/other/b.ts"), "export {};\n");
    const config = parseConfig('[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n', root);
    expect(
      (await runEngine(config, await loadRules(config), { today: TODAY, only: ["no-import-cycles"] })).violations,
    ).toEqual([]);
    writeFileSync(
      join(parent.path, "tsconfig.json"),
      '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["./proj/src/lib/*"] } } }\n',
    );
    const warm = warmCycles(root);
    expect(warm.exitCode).toBe(1);
    expect(warm.stderr.toString() + warm.stdout.toString()).toContain("import each other");

    const { root: bomRoot, config: bomConfig } = project(
      {
        "tsconfig.json": '\uFEFF{ "extends": "./base.json" }\n',
        "base.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["./src/other/*"] } } }\n',
        "src/a.ts": 'import "@lib/b";\n',
        "src/lib/b.ts": 'import "../a";\n',
        "src/other/b.ts": "export {};\n",
      },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _bom = bomRoot;
    expect(
      (await runEngine(bomConfig, await loadRules(bomConfig), { today: TODAY, only: ["no-import-cycles"] })).violations,
    ).toEqual([]);
    writeFileSync(
      join(bomRoot.path, "base.json"),
      '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["./src/lib/*"] } } }\n',
    );
    const warmBom = warmCycles(bomRoot.path);
    expect(warmBom.exitCode).toBe(1);
    expect(warmBom.stderr.toString() + warmBom.stdout.toString()).toContain("import each other");
  });

  it("does not crash on an unreadable tsconfig.json", async () => {
    const { root, config } = project(
      { "other/tsconfig.json": "{}\n", "src/a.ts": "export {};\n" },
      '[rules]\nrecommended = true\nskip = [{ id = "no-raw-temp", reason = "#1" }]\n',
    );
    using _ = root;
    chmodSync(join(root.path, "other/tsconfig.json"), 0);
    const result = await runEngine(config, await loadRules(config), { today: TODAY, only: ["no-import-cycles"] });
    chmodSync(join(root.path, "other/tsconfig.json"), 0o644);
    expect(result.problems).toEqual([]);
  });
});
