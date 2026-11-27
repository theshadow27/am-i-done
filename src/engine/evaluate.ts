import { type Ast, type Parser, parseLoaded } from "./ast.ts";
import { buildGraph, type ImportGraph } from "./graph.ts";
import { maskNonCode, maskNonComments } from "./mask.ts";
import {
  type CheckRule,
  type FileMeta,
  isChecked,
  mintChecked,
  mintSkipped,
  position,
  type Rule,
  snippetAt,
  type Verdict,
  type Violation,
} from "./rule.ts";
import { suppressionAt } from "./suppress.ts";

const SCRIPTS = new Set(["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"]);

/** Whether `rule` looks at `file` at all, by its `tests` setting. Path globs are the caller's concern. */
export function wantsTests(rule: Rule, file: FileMeta): boolean {
  const tests = rule.tests ?? "include";
  return tests === "include" || (tests === "only") === file.isTest;
}

/** The violation a bad suppression of `rule` adds: `<id>-missing-reason` or `<id>-missing-issue`. */
const meta = new Map<string, CheckRule>();
function suppressionRule(rule: Rule, problem: "reason" | "issue"): CheckRule {
  const id = `${rule.id}-missing-${problem}`;
  let derived = meta.get(id);
  if (derived === undefined) {
    derived = {
      id,
      type: "check",
      category: rule.category,
      scold: problem === "reason" ? "A suppression must say why." : "A suppression must cite the issue that tracks it.",
      guidance: [
        problem === "reason"
          ? `Write the reason after the colon: // doing-it-wrong-ignore ${rule.id}: <why> (#123)`
          : "Add the issue: `#123`, or its URL. Open one if none exists; the exception is debt until it closes.",
      ],
      check: mintSkipped,
    };
    meta.set(id, derived);
  }
  return derived;
}

/** What every rule in a run shares: the files, and each file's tree and the graph, made once. */
export interface Workspace {
  readonly root: string;
  readonly files: ReadonlyMap<string, FileMeta>;
  readonly requireIssue: boolean;
  ast(file: FileMeta): Ast;
  graph(): ImportGraph;
}

/** A workspace over `files`. `parser` must already be loaded (`loadParser`) when any rule needs trees. */
export function workspace(
  root: string,
  files: ReadonlyMap<string, FileMeta>,
  { requireIssue, parser }: { requireIssue: boolean; parser?: Parser },
): Workspace {
  const trees = new Map<string, Ast>();
  let graph: ImportGraph | undefined;
  return {
    root,
    files,
    requireIssue,
    ast(file) {
      if (parser === undefined)
        throw new Error("no parser was loaded: a rule that calls ctx.ast() must set `ast: true`");
      const tree = trees.get(file.relativePath) ?? parseLoaded(file.relativePath, file.content, parser);
      trees.set(file.relativePath, tree);
      return tree;
    },
    graph: () => {
      graph ??= buildGraph(root, files);
      return graph;
    },
  };
}

export interface Evaluation {
  violations: Violation[];
  checked: boolean;
  /** The rule threw: a crash, or a file it could not parse. */
  error?: string;
}

/** Run one rule over one file, applying suppression comments. A throw is caught and reported, not fatal. */
export function evaluate(rule: Rule, file: FileMeta, ws: Workspace): Evaluation {
  const { requireIssue } = ws;
  const violations: Violation[] = [];
  let lines: string[] | undefined;
  const violated = (line: number, column: number, snippet: string) => {
    lines ??= file.content.split("\n");
    const suppression = suppressionAt(lines, line, rule.id, { requireIssue });
    const at = { file: file.relativePath, line, column, snippet };
    if (suppression.kind === "none") violations.push({ rule, ...at });
    else if (suppression.kind === "missing-reason") violations.push({ rule: suppressionRule(rule, "reason"), ...at });
    else if (suppression.kind === "missing-issue") violations.push({ rule: suppressionRule(rule, "issue"), ...at });
  };
  const ctx = {
    file,
    files: ws.files,
    violated,
    checked: mintChecked,
    skipped: mintSkipped,
    ast: () => ws.ast(file),
    graph: () => ws.graph(),
  };
  try {
    return { violations, checked: isChecked(dispatch(rule, ctx)) };
  } catch (error) {
    return { violations, checked: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function dispatch(rule: Rule, ctx: Parameters<CheckRule["check"]>[0]): Verdict {
  if (rule.type === "check") return rule.check(ctx);
  const { content } = ctx.file;
  if (rule.type === "import") {
    for (const specifier of ctx.file.imports) {
      if (!rule.pattern.test(specifier)) continue;
      const offset = Math.max(0, content.search(new RegExp(`["'\`]${escapeRegExp(specifier)}["'\`]`)));
      const { line, column } = position(content, offset);
      ctx.violated(line, column, snippetAt(content, offset));
    }
    return ctx.checked();
  }
  const scope = SCRIPTS.has(ctx.file.ext) ? (rule.scope ?? "code") : "all";
  const text = scope === "code" ? maskNonCode(content) : scope === "comments" ? maskNonComments(content) : content;
  for (const match of text.matchAll(rule.pattern)) {
    const { line, column } = position(content, match.index);
    ctx.violated(line, column, snippetAt(content, match.index));
  }
  return ctx.checked();
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
