/**
 * The review of record: a pull request comment that says which commit was reviewed and what the
 * verdict is. `scripts/review-pr.ts` writes them; anything else that posts the same header lines is
 * read the same way.
 *
 *   **Disposition:** PASS | CHANGES_REQUESTED | NO_VERDICT      or      **Decision:** merge
 *   **Head:** `<full commit SHA>`
 *   **Base:** `<branch it would merge into>`
 *   **Material:** 3                                 (optional: how many blocking issues)
 *   **Reviewer:** claude, codex                     (optional: whose verdict it is, for each of them)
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
  /** Whose verdict it is, in lower case. Empty when the record does not say. */
  reviewers: string[];
}

/** A maintainer's own call to merge, over whatever the last review said. It must give a reason. */
export interface Decision {
  kind: "decision";
  sha: string;
  base: string;
}

/** It gives a verdict and is no record that can be read. Which way the verdict went is not guessed at. */
export interface Unreadable {
  kind: "unreadable";
  why: string;
}

/** Only the top of a comment can be a record, so one quoted further down never counts. */
const HEADER_LINES = 8;
/** As lenient as Markdown is. */
const FIELD = /^ {0,3}\*\*(Disposition|Decision|Head|Base|Material|Reviewer)(?::\*\*|\*\*:)(.*)$/i;
/** The line shows someone else's words. */
const quoted = (line: string) => /^\s*>/.test(line);
const HEADING = /^ {0,3}#{1,6}\s/;
const FULL_SHA = /^`?([0-9a-f]{40})`?$/;

/** A name that one reviewer goes by: it is shown in a commit status, so nothing else may stand in it. */
const REVIEWER = /^[a-z0-9][a-z0-9._-]{0,38}$/i;

/** The header lines `review-pr` puts at the top of its report. */
export function reviewHeader(
  disposition: Disposition,
  headSha: string,
  base: string,
  material: number,
  reviewers: readonly string[] = [],
): string[] {
  return [
    `**Disposition:** ${disposition}`,
    `**Head:** \`${headSha}\``,
    `**Base:** \`${base}\``,
    `**Material:** ${material}`,
    ...(reviewers.length === 0 ? [] : [`**Reviewer:** ${reviewers.join(", ")}`]),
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

/** What Markdown shows as something other than text: inline code, tags, check boxes and emphasis. */
const MARKUP = /`[^`]*`|<[^<>]*>|\[[ x]\]|[*_~]/i;
/** No word before it: only signs, digits, and at most one list marker of a letter or a roman numeral. */
const VERDICT = /^\P{L}*(?:(?:[a-z]|[ivx]+)[.)]\P{L}*)?(?:Disposition|Decision|Verdict)(?![\p{L}\p{N}])/iu;

/**
 * Whether a line starts with a verdict, however it is written, the value on it or below: `- __Disposition:__ PASS`
 * does, and so does the heading `## Verdict`. One that goes on in lower case is a sentence ("Decision makers").
 * Looser than what is read as a record, so that a verdict in another form is asked about and not skipped. Quotes
 * and inline code only show one.
 */
function givesVerdict(line: string): boolean {
  if (quoted(line)) return false;
  const text = line.split(MARKUP).join("");
  const start = VERDICT.exec(text)?.[0];
  return start !== undefined && !/^\s*\p{Ll}/u.test(text.slice(start.length));
}

/** Nothing but the word: above a record it is the record's own title. */
const TITLE = /^\P{L}*(?:Disposition|Decision|Verdict)[^\p{L}\p{N}]*$/iu;

/** The names of a `**Reviewer:**` line, or `undefined` when one of them is no name. */
function reviewerNames(line: string): string[] | undefined {
  const names = line.split(",").map((name) => name.trim().toLowerCase());
  return names.every((name) => REVIEWER.test(name)) ? names : undefined;
}

export interface Named {
  /** From `**Reviewer:**` lines. Empty when there is none, or one of them is not a list of names. */
  reviewers: string[];
  /** From a `**Head:**` line, shortened or not. */
  commit: string | undefined;
}

/** Whose verdict it is and of which commit, as far as the fields of an unreadable one say so, in any text it had. */
export function namedIn(texts: readonly string[]): Named {
  const lines = texts.flatMap((text) => withoutFences(text.split(/\r?\n/)));
  const values = (name: string) =>
    lines.flatMap((line) => {
      const [, field = "", value = ""] = FIELD.exec(line) ?? [];
      return field.toLowerCase() === name ? [value.trim()] : [];
    });
  const reviewers = values("reviewer").map(reviewerNames);
  const commits = new Set(values("head").map((value) => /^`?([0-9a-f]{7,40})`?$/i.exec(value)?.[1]?.toLowerCase()));
  return {
    reviewers: reviewers.includes(undefined) ? [] : [...new Set(reviewers.flatMap((names) => names ?? []))],
    commit: commits.size === 1 ? [...commits][0] : undefined,
  };
}

/** The record a comment holds, or `undefined` when it is an ordinary comment. */
export function parseRecord(body: string): Review | Decision | Unreadable | undefined {
  const lines = withoutFences(body.split(/\r?\n/));
  const top = lines.slice(0, HEADER_LINES).map((line) => ({ line, match: FIELD.exec(line) }));
  const field = (name: string) =>
    top.flatMap(({ match }) => (match?.[1]?.toLowerCase() === name ? [(match[2] ?? "").trim()] : []));
  const dispositions = field("disposition");
  const decisions = field("decision");
  const unreadable = (why: string): Unreadable => ({ kind: "unreadable", why });
  // Not skipped: a change request further down would leave an older pass standing.
  if (dispositions.length + decisions.length === 0)
    return lines.some(givesVerdict)
      ? unreadable("a record must start its comment, below at most a heading")
      : undefined;
  // Findings below a record may mention a verdict in their text, but not start a line with one.
  const verdict = top.findIndex(({ match }) => /^d/i.test(match?.[1] ?? ""));
  const others = lines.filter(
    (line, at) => at !== verdict && givesVerdict(line) && !(at < verdict && TITLE.test(line)),
  );
  if (others.length > 0) return unreadable("more than one disposition or decision");
  // Text above it, a code fence included, is someone writing about a record.
  const other = top.findIndex(({ line, match }) => match === null && line.trim() !== "" && !HEADING.test(line));
  if (other !== -1 && other < verdict) return unreadable("a record must start its comment, below at most a heading");
  const heads = field("head");
  const sha = heads.length === 1 ? FULL_SHA.exec(heads[0] ?? "")?.[1] : undefined;
  if (sha === undefined) return unreadable("no single **Head:** line with a full 40-character SHA");
  const bases = field("base").map((name) => name.replace(/^`(.*)`$/, "$1"));
  const [base] = bases;
  if (base === undefined || base === "" || bases.length > 1)
    return unreadable("no single **Base:** line with the branch");

  if (decisions.length === 1) {
    if (decisions[0] !== "merge") return unreadable("the only decision is **Decision:** merge");
    const reason = lines.some((line) => line.trim() !== "" && !FIELD.test(line) && !HEADING.test(line));
    return reason ? { kind: "decision", sha, base } : unreadable("a decision must give its reason");
  }

  const disposition = DISPOSITIONS.find((d) => d === dispositions[0]);
  if (disposition === undefined) return unreadable(`the disposition is not one of ${DISPOSITIONS.join(", ")}`);
  const counts = field("material");
  if (counts.length > 1 || counts.some((count) => !/^\d+$/.test(count)))
    return unreadable("**Material:** is not one whole number");
  const material = counts[0] === undefined ? undefined : Number(counts[0]);
  if (disposition !== "CHANGES_REQUESTED" && material !== undefined && material > 0)
    return unreadable(`${disposition} with material issues`);
  const by = field("reviewer");
  const reviewers = by.length === 0 ? [] : by.length === 1 ? reviewerNames(by.join()) : undefined;
  if (reviewers === undefined) return unreadable("**Reviewer:** is not one line of names, separated by commas");
  return { kind: "review", disposition, sha, base, material, reviewers };
}
