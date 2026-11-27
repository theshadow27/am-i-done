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

export interface Evaluation {
  violations: Violation[];
  checked: boolean;
}

/** Run one rule over one file, applying suppression comments. */
export function evaluate(
  rule: Rule,
  file: FileMeta,
  files: ReadonlyMap<string, FileMeta>,
  { requireIssue }: { requireIssue: boolean },
): Evaluation {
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
  const verdict = dispatch(rule, { file, files, violated, checked: mintChecked, skipped: mintSkipped });
  return { violations, checked: isChecked(verdict) };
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
