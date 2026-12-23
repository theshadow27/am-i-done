/**
 * The review of record: a pull request comment that says which commit was reviewed and what the
 * verdict is. `scripts/review-pr.ts` writes them; anything else that posts the same header lines is
 * read the same way.
 *
 *   **Disposition:** PASS | CHANGES_REQUESTED | NO_VERDICT      or      **Decision:** merge
 *   **Head:** `<full commit SHA>`
 *   **Base:** `<branch it would merge into>`
 *   **Material:** 3                                 (optional: how many blocking issues)
 */

/** NO_VERDICT: a reviewer crashed or could not be understood. It allows nothing, and found nothing. */
export const DISPOSITIONS = ["PASS", "CHANGES_REQUESTED", "NO_VERDICT"] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

export interface Review {
  kind: "review";
  disposition: Disposition;
  sha: string;
  /** The branch the diff was against: the same head merges more commits into another one. */
  base: string;
  /** Blocking issues, when the record counts them. */
  material: number | undefined;
}

/** A maintainer's own call to merge, over whatever the last review said. It must give a reason. */
export interface Decision {
  kind: "decision";
  sha: string;
  base: string;
}

export interface Malformed {
  kind: "malformed";
  why: string;
}

/** Only the top of a comment can be a record, so one quoted further down never counts. */
const HEADER_LINES = 8;
/** As lenient as Markdown is: a change request that looks right but is not read would leave an older pass standing. */
const FIELD = /^ {0,3}\*\*(Disposition|Decision|Head|Base|Material)(?::\*\*|\*\*:)(.*)$/i;
/** A verdict's mark, wherever it stands in a line that is not a quote. */
const MARK = /\*\*(Disposition|Decision)(?::\*\*|\*\*:)/i;
const holdsMark = (line: string) => !/^\s*>/.test(line) && MARK.test(line.replace(/`[^`]*`/g, ""));
const HEADING = /^ {0,3}#{1,6}\s/;
const FULL_SHA = /^`?([0-9a-f]{40})`?$/;

/** The header lines `review-pr` puts at the top of its report. */
export function reviewHeader(disposition: Disposition, headSha: string, base: string, material: number): string[] {
  return [
    `**Disposition:** ${disposition}`,
    `**Head:** \`${headSha}\``,
    `**Base:** \`${base}\``,
    `**Material:** ${material}`,
  ];
}

/**
 * The lines with every fenced code block replaced by text that is no field: one shows a record, and is not
 * one. A fence that is never closed is left as it is.
 */
function withoutFences(lines: readonly string[]): string[] {
  const out = [...lines];
  let open: { mark: string; at: number } | undefined;
  for (const [at, line] of lines.entries()) {
    const [, mark = "", rest = ""] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (mark === "") continue;
    if (open === undefined) open = { mark, at };
    else if (mark.startsWith(open.mark) && rest.trim() === "") {
      out.fill("(code)", open.at, at + 1);
      open = undefined;
    }
  }
  return out;
}

/**
 * Whether a line gives a verdict, however it is written: `- __Disposition:__ PASS` does. Looser than what is
 * read as a record, so that a change request in another form is asked about and not skipped. Quotes and
 * inline code only show one. A list may be lettered or roman, but one such marker is all a line has: "e.g." is
 * two, and "Note." is none.
 */
function givesVerdict(line: string): boolean {
  if (/^\s*>/.test(line)) return false;
  const text = line.replace(/`[^`]*`|[*_~]/g, "");
  const start = /^(?:[\s+#|-]|\(?\d+[.)]|\[[ x]\]|<[^<>]*>)*/;
  const rest = text
    .replace(start, "")
    .replace(/^\(?(?:[a-z]|[ivx]{2,5})[.)]/i, "")
    .replace(start, "");
  return /^(?:Disposition|Decision)(?:\s|<[^<>]*>)*:/i.test(rest);
}

/** The record a comment holds, or `undefined` when it is an ordinary comment. */
export function parseRecord(body: string): Review | Decision | Malformed | undefined {
  const lines = withoutFences(body.split(/\r?\n/));
  const top = lines.slice(0, HEADER_LINES).map((line) => ({ line, match: FIELD.exec(line) }));
  const field = (name: string) =>
    top.flatMap(({ match }) => (match?.[1]?.toLowerCase() === name ? [(match[2] ?? "").trim()] : []));
  const dispositions = field("disposition");
  const decisions = field("decision");
  const malformed = (why: string): Malformed => ({ kind: "malformed", why });
  // Not skipped: a change request further down would leave an older pass standing.
  if (dispositions.length + decisions.length === 0)
    return lines.some((line) => givesVerdict(line) || holdsMark(line))
      ? malformed("a record must start its comment, below at most a heading")
      : undefined;
  // Findings below a record may name a mark in their text, but not start a line with one.
  if (lines.filter(givesVerdict).length > 1) return malformed("more than one disposition or decision");
  // Text above it, a code fence included, is someone writing about a record.
  const other = top.findIndex(({ line, match }) => match === null && line.trim() !== "" && !HEADING.test(line));
  const verdict = top.findIndex(({ match }) => /^d/i.test(match?.[1] ?? ""));
  if (other !== -1 && other < verdict) return malformed("a record must start its comment, below at most a heading");
  const heads = field("head");
  const sha = heads.length === 1 ? FULL_SHA.exec(heads[0] ?? "")?.[1] : undefined;
  if (sha === undefined) return malformed("no single **Head:** line with a full 40-character SHA");
  const bases = field("base").map((name) => name.replace(/^`(.*)`$/, "$1"));
  const [base] = bases;
  if (base === undefined || base === "" || bases.length > 1)
    return malformed("no single **Base:** line with the branch");

  if (decisions.length === 1) {
    if (decisions[0] !== "merge") return malformed("the only decision is **Decision:** merge");
    const reason = lines.some((line) => line.trim() !== "" && !FIELD.test(line) && !HEADING.test(line));
    return reason ? { kind: "decision", sha, base } : malformed("a decision must give its reason");
  }

  const disposition = DISPOSITIONS.find((d) => d === dispositions[0]);
  if (disposition === undefined) return malformed(`the disposition is not one of ${DISPOSITIONS.join(", ")}`);
  const counts = field("material");
  if (counts.length > 1 || counts.some((count) => !/^\d+$/.test(count)))
    return malformed("**Material:** is not one whole number");
  const material = counts[0] === undefined ? undefined : Number(counts[0]);
  if (disposition !== "CHANGES_REQUESTED" && (material ?? 0) > 0)
    return malformed(`${disposition} with material issues`);
  return { kind: "review", disposition, sha, base, material };
}
