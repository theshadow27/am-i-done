import { DEFAULT_INCLUDE } from "../config.js";
import { isSpecName } from "../discover-specs.js";
import { byClass, type TestsConfig } from "../test-classes.js";
import { loadParser, type Parser } from "./ast.js";
import { evaluate, wantsTests, workspace } from "./evaluate.js";
import { fileMeta, matchesAny } from "./files.js";
import type { Rule } from "./rule.js";

export interface TestRuleOptions {
  /** Default oxc, which needs no project setup. */
  parser?: Parser;
  /** `[rules] include` for a rule without `files`. Default the package's. */
  include?: readonly string[];
  /** Default true, as `[suppression] require_issue`. */
  requireIssue?: boolean;
  /** done.toml's `[tests]`. Absent, a rule with a `testClass` sees every file as one of its class. */
  testClasses?: TestsConfig;
}

export interface Found {
  file: string;
  line: number;
  column: number;
  snippet: string;
  /** The rule's id, or `<id>-unused-suppression` and kin for a suppression the rule judged. */
  rule: string;
}

/**
 * Run one rule over files held in memory, as the engine would: for a spec of the rule itself, when
 * a fixture is not enough (a case built in code, or coverage of the rule under `bun test`). Files
 * are keyed by path relative to the project root; the rule sees every one in `ctx.files` and is run
 * on those its `files` and `tests` select. A rule that throws makes this throw.
 */
export async function testRule(
  rule: Rule,
  files: Record<string, string>,
  options: TestRuleOptions = {},
): Promise<Found[]> {
  const parser = options.parser ?? "oxc";
  await loadParser(parser);
  const metas = new Map(Object.entries(files).map(([path, content]) => [path, fileMeta("/project", path, content)]));
  const { testClasses } = options;
  const classes = testClasses && byClass([...metas.keys()].filter(isSpecName), testClasses);
  const ws = workspace("/project", metas, {
    requireIssue: options.requireIssue ?? true,
    parser,
    ...(testClasses === undefined ? {} : { testClasses }),
  });
  const globs = rule.files ?? options.include ?? DEFAULT_INCLUDE;
  return [...metas.values()]
    .filter((file) => matchesAny(globs, file.relativePath) && wantsTests(rule, file, classes))
    .flatMap((file) => {
      const { violations, error } = evaluate(rule, file, ws);
      if (error !== undefined) throw new Error(`rule "${rule.id}" failed on ${file.relativePath}: ${error}`);
      return violations.map((v) => ({
        file: v.file,
        line: v.line,
        column: v.column,
        snippet: v.snippet,
        rule: v.rule.id,
      }));
    });
}
