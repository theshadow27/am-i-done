import { jsxIn, maskNonComments } from "./mask.ts";
import { SCRIPT_EXTENSIONS } from "./rule.ts";

/**
 * Suppression comments.
 *
 *   // doing-it-wrong-ignore <rule-id>: <reason> (#123)
 *   // doing-it-wrong-ignore-file <rule-id>: <reason> (#123)
 *
 * The first applies to a violation on its own line or up to {@link WINDOW} lines below it; the
 * second, anywhere in its file, which it says in so many words. Any comment opener works (`//`,
 * `/*`, `#`, `<!--`, `--`), so the same annotation serves YAML, shell, SQL and Markdown. In a script
 * only real comments count: the same text inside a string is data.
 *
 * Every suppression must say why, and under `require_issue` cite the issue that tracks it (`#123` or
 * a URL). One that suppresses nothing is stale and is reported, so an exception cannot outlive the
 * code it excused.
 */

export const WINDOW = 2;

export interface Suppression {
  /** 1-based line of the comment. */
  line: number;
  ruleId: string;
  /** `doing-it-wrong-ignore-file`: anywhere in the file. */
  wholeFile: boolean;
  reason: string;
  /** What is wrong with the suppression itself, if anything. */
  problem?: "reason" | "issue";
}

const DIRECTIVE = /(?:\/\/|\/\*|#|<!--|--)\s*doing-it-wrong-ignore(-file)?\s+([a-z0-9]+(?:-[a-z0-9]+)*)\s*(?::(.*))?$/;
/** `#123`, or a link with a path. */
const ISSUE = /(?:^|[\s(])#[1-9]\d*\b|https?:\/\/[^\s/]+\/\S+/;

/** Every suppression in a file. */
export function suppressions(content: string, ext: string, { requireIssue }: { requireIssue: boolean }): Suppression[] {
  const text = SCRIPT_EXTENSIONS.has(ext) ? maskNonComments(content, { jsx: jsxIn(ext) }) : content;
  return text.split("\n").flatMap((line, i) => {
    const match = DIRECTIVE.exec(line);
    if (match === null) return [];
    const reason = (match[3] ?? "").replace(/\*\/|-->/g, "").trim();
    const problem =
      reason === "" || reason === "<reason>" ? "reason" : requireIssue && !ISSUE.test(reason) ? "issue" : undefined;
    return [
      {
        line: i + 1,
        ruleId: match[2] as string,
        wholeFile: match[1] !== undefined,
        reason,
        ...(problem ? { problem } : {}),
      },
    ];
  });
}

/** Whether `s` covers a violation of `ruleId` at `line`. */
export const covers = (s: Suppression, ruleId: string, line: number): boolean =>
  s.ruleId === ruleId && (s.wholeFile || (line >= s.line && line <= s.line + WINDOW));
