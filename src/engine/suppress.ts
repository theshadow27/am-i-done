/**
 * Suppression comments.
 *
 *   // doing-it-wrong-ignore <rule-id>: <reason> (#123)
 *
 * `not-doing-it-wrong` and `dotw-ignore` are accepted spellings. Any comment opener works (`//`,
 * `/*`, `#`, `<!--`, `--`), so the same annotation serves YAML, shell, SQL and Markdown. One applies
 * to a violation on its own line or up to {@link WINDOW} lines below it; one in the first
 * {@link HEADER} lines of a file applies to the whole file.
 *
 * A suppression with no reason still suppresses, but adds a `<rule-id>-missing-reason` violation,
 * and under `require_issue` one whose reason cites no issue adds `<rule-id>-missing-issue`: an
 * exception has to say why, and where its removal is tracked.
 */

export const WINDOW = 2;
export const HEADER = 5;

const SPELLINGS = "(?:@?doing-it-wrong-ignore|not-doing-it-wrong|dotw-ignore)";
const OPENER = "(?://|/\\*|#|<!--|--)";
/** `#123`, or a link. */
const ISSUE = /(?:^|[\s(])#\d+\b|https?:\/\/\S+/;

export type Suppression =
  | { kind: "none" }
  | { kind: "ok"; reason: string }
  | { kind: "missing-reason" }
  | { kind: "missing-issue"; reason: string };

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether the violation of `ruleId` at 1-based `line` of `lines` is suppressed, and how well. */
export function suppressionAt(
  lines: readonly string[],
  line: number,
  ruleId: string,
  { requireIssue }: { requireIssue: boolean },
): Suppression {
  const pattern = new RegExp(`${OPENER}\\s*${SPELLINGS}\\s+${escapeRegExp(ruleId)}\\s*(?::(.*))?$`, "i");
  const at = line - 1;
  const candidates = new Set<number>();
  for (let i = 0; i < Math.min(HEADER, lines.length); i++) candidates.add(i);
  for (let i = Math.max(0, at - WINDOW); i <= at; i++) candidates.add(i);
  for (const i of candidates) {
    const match = pattern.exec(lines[i] ?? "");
    if (match === null) continue;
    const reason = (match[1] ?? "").replace(/\*\/|-->/g, "").trim();
    if (reason === "" || reason === "<reason>") return { kind: "missing-reason" };
    return requireIssue && !ISSUE.test(reason) ? { kind: "missing-issue", reason } : { kind: "ok", reason };
  }
  return { kind: "none" };
}
