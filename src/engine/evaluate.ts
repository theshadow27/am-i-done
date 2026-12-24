import { classesOnly, type TestClass, type TestClasses } from "../test-classes.js";
import { type Ast, parseLoaded, type Parser } from "./ast.js";
import { buildGraph, type ImportGraph } from "./graph.js";
import { jsxIn, maskComments, maskNonCode, maskNonComments } from "./mask.js";
import {
  type CheckRule,
  type FileMeta,
  importOffset,
  isChecked,
  mintChecked,
  mintSkipped,
  position,
  type Rule,
  SCRIPT_EXTENSIONS,
  snippetAt,
  type Verdict,
  type Violation,
} from "./rule.js";
import { covers, type Suppression, suppressions } from "./suppress.js";

/**
 * Whether `rule` looks at `file` at all, by its `tests` and `testClass` settings. Path globs are the
 * caller's concern. `classes` is each class's specs, as its stage runs them. Without it (a fixture,
 * which no project's globs describe) every file counts as one of the rule's class.
 */
export function wantsTests(rule: Rule, file: FileMeta, classes?: ClassSpecs): boolean {
  if (rule.testClass !== undefined && classes?.get(rule.testClass)?.includes(file.relativePath) === false) return false;
  const tests = rule.tests ?? "include";
  return tests === "include" || (tests === "only") === file.isTest;
}

export type ClassSpecs = ReadonlyMap<TestClass, readonly string[]>;

type SuppressionProblem = "reason" | "issue" | "unused";

const SCOLD: Record<SuppressionProblem, string> = {
  reason: "A suppression must say why.",
  issue: "A suppression must cite the issue that tracks it.",
  unused: "This suppression no longer suppresses anything.",
};

const guidance = (id: string, problem: SuppressionProblem): string =>
  ({
    reason: `Write the reason after the colon: // doing-it-wrong-ignore ${id}: <why> (#123)`,
    issue: "Add the issue: `#123`, or its URL. Open one if none exists; the exception is debt until it closes.",
    unused: "Delete it: the code it excused is gone or fixed. Close its issue if nothing else needs it.",
  })[problem];

/** The violation a bad suppression of `rule` adds: `<id>-missing-reason`, `<id>-missing-issue`, `<id>-unused-suppression`. */
const derived = new Map<string, CheckRule>();
function suppressionRule(rule: Rule, problem: SuppressionProblem): CheckRule {
  const id = problem === "unused" ? `${rule.id}-unused-suppression` : `${rule.id}-missing-${problem}`;
  const known = derived.get(id);
  if (known !== undefined) return known;
  const made: CheckRule = {
    id,
    type: "check",
    category: rule.category,
    scold: SCOLD[problem],
    guidance: [guidance(rule.id, problem)],
    check: mintSkipped,
  };
  derived.set(id, made);
  return made;
}

/** What every rule in a run shares: the files, the graph, and the tree of each file until it is released. */
export interface Workspace {
  readonly root: string;
  readonly files: ReadonlyMap<string, FileMeta>;
  readonly requireIssue: boolean;
  readonly testClasses: TestClasses;
  ast(file: FileMeta): Ast;
  /** The tree of a file other than the one in hand. Kept to the end, since the next file may ask for it too. */
  followed(file: FileMeta): Ast;
  graph(): ImportGraph;
  suppressions(file: FileMeta): readonly Suppression[];
  /** Every rule has seen `file`: let go of its suppressions, and of its tree unless a rule followed an import to it. */
  release(file: FileMeta): void;
}

/** A workspace over `files`. `parser` must already be loaded (`loadParser`) when any rule needs trees. */
export function workspace(
  root: string,
  files: ReadonlyMap<string, FileMeta>,
  {
    requireIssue,
    parser,
    build,
    testClasses = {},
  }: { requireIssue: boolean; parser?: Parser; build?: () => ImportGraph; testClasses?: TestClasses },
): Workspace {
  const trees = new Map<string, Ast>();
  const kept = new Set<string>();
  const suppressed = new Map<string, Suppression[]>();
  let graph: ImportGraph | undefined;
  const ast = (file: FileMeta): Ast => {
    if (parser === undefined) throw new Error("no parser was loaded: a rule that calls ctx.ast() must set `ast: true`");
    const tree = trees.get(file.relativePath) ?? parseLoaded(file.relativePath, file.content, parser);
    trees.set(file.relativePath, tree);
    return tree;
  };
  return {
    root,
    files,
    requireIssue,
    testClasses: classesOnly(testClasses),
    ast,
    followed(file) {
      kept.add(file.relativePath);
      return ast(file);
    },
    graph: () => {
      graph ??= build === undefined ? buildGraph(root, files) : build();
      return graph;
    },
    suppressions(file) {
      const found = suppressed.get(file.relativePath) ?? suppressions(file.content, file.ext, { requireIssue });
      suppressed.set(file.relativePath, found);
      return found;
    },
    release(file) {
      suppressed.delete(file.relativePath);
      if (!kept.has(file.relativePath)) trees.delete(file.relativePath);
    },
  };
}

export interface Evaluation {
  violations: Violation[];
  checked: boolean;
  /** The rule threw: a crash, or a file it could not parse. */
  error?: string;
}

/**
 * Run one rule over one file, applying suppression comments. A throw is caught and reported, not
 * fatal. A suppression of this rule that covered nothing, or that gives no reason or issue, is a
 * violation at the suppression.
 */
export function evaluate(rule: Rule, file: FileMeta, ws: Workspace): Evaluation {
  const violations: Violation[] = [];
  const mine = ws.suppressions(file).filter((s) => s.ruleId === rule.id);
  const used = new Set<Suppression>();
  const violated = (line: number, column: number, snippet: string) => {
    const suppression = mine.find((s) => covers(s, rule.id, line));
    if (suppression === undefined) violations.push({ rule, file: file.relativePath, line, column, snippet });
    else used.add(suppression);
  };
  const ctx = {
    file,
    files: ws.files,
    violated,
    checked: mintChecked,
    skipped: mintSkipped,
    ast: (path?: string) => {
      if (path === undefined) return ws.ast(file);
      const other = ws.files.get(path);
      if (other === undefined) throw new Error(`ctx.ast("${path}"): not a loaded file`);
      return other === file ? ws.ast(file) : ws.followed(other);
    },
    graph: () => ws.graph(),
    testClasses: ws.testClasses,
  };
  let checked: boolean;
  try {
    checked = isChecked(dispatch(rule, ctx));
  } catch (error) {
    return { violations, checked: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (mine.length === 0) return { violations, checked };
  const lines = file.content.split("\n");
  for (const s of mine) {
    const problem = used.has(s) ? s.problem : "unused";
    if (problem === undefined) continue;
    const snippet = (lines[s.line - 1] ?? "").trim();
    violations.push({
      rule: suppressionRule(rule, problem),
      file: file.relativePath,
      line: s.line,
      column: 1,
      snippet,
    });
  }
  return { violations, checked };
}

function dispatch(rule: Rule, ctx: Parameters<CheckRule["check"]>[0]): Verdict {
  if (rule.type === "check") return rule.check(ctx);
  const { content, ext } = ctx.file;
  const jsx = { jsx: jsxIn(ext) };
  if (rule.type === "import") {
    const code = maskComments(content, jsx);
    let offset = 0;
    for (const specifier of ctx.file.imports) {
      if (!rule.pattern.test(specifier)) continue;
      offset = importOffset(code, specifier, offset);
      const { line, column } = position(content, offset);
      ctx.violated(line, column, snippetAt(content, offset));
      offset++;
    }
    return ctx.checked();
  }
  const scope = SCRIPT_EXTENSIONS.has(ext) ? (rule.scope ?? "code") : "all";
  const text =
    scope === "code" ? maskNonCode(content, jsx) : scope === "comments" ? maskNonComments(content, jsx) : content;
  for (const match of text.matchAll(rule.pattern)) {
    const { line, column } = position(content, match.index);
    ctx.violated(line, column, snippetAt(content, match.index));
  }
  return ctx.checked();
}
