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

export interface Malformed {
  kind: "malformed";
  why: string;
}

/** Only the top of a comment can be a record, so one quoted further down never counts. */
const HEADER_LINES = 8;
/** As lenient as Markdown is: a change request that looks right but is not read would leave an older pass standing. */
const FIELD = /^ {0,3}\*\*(Disposition|Decision|Head|Base|Material|Reviewer)(?::\*\*|\*\*:)(.*)$/i;
/** The line shows someone else's words. */
const quoted = (line: string) => /^\s*>/.test(line);
/** A verdict's mark, wherever it stands in a line that is not a quote. */
const MARK = /\*\*(Disposition|Decision|Verdict)(?::\*\*|\*\*:)/i;
const holdsMark = (line: string) => !quoted(line) && MARK.test(line.replace(/`[^`]*`/g, ""));
const HEADING = /^ {0,3}#{1,6}\s/;
const FULL_SHA = /^`?([0-9a-f]{40})`?$/;

/** A name that one reviewer goes by: it is shown in a commit status, so nothing else may stand in it. */
const REVIEWER = /^[a-z0-9][a-z0-9._-]{0,38}$/i;
export const isReviewerName = (name: string): boolean => REVIEWER.test(name);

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
/** No word before the verdict: only signs, digits, and at most one list marker of a letter or a roman numeral. */
const VERDICT = /^\P{L}*(?:(?:[a-z]|[ivx]+)[.)]\P{L}*)?(?:Disposition|Decision|Verdict)\s*:/iu;

/**
 * Whether a line gives a verdict, however it is written: `- __Disposition:__ PASS` does. Looser than what is
 * read as a record, so that a change request in another form is asked about and not skipped. Quotes and
 * inline code only show one.
 */
const givesVerdict = (line: string) => !quoted(line) && VERDICT.test(line.split(MARKUP).join(""));

const CHANGES = String.raw`(?<!\bno )CHANGES?[\s_-]*REQUESTED`;
/** Said in a sentence, or below a heading. Only a change request is looked for this far: missing one lets it be merged over. */
const SAID = new RegExp(String.raw`\b(?:disposition|verdict)\b[^\p{L}\p{N}\n]*(?:is\s+)?${CHANGES}`, "iu");
const HEADED = new RegExp(
  String.raw`^[^\p{L}\p{N}\n]*(?:disposition|verdict)[^\p{L}\p{N}\n]*\n[^\p{L}\p{N}]*${CHANGES}`,
  "imu",
);
/** What follows the colon of a line that gives a verdict. */
const REFUSES = new RegExp(String.raw`${CHANGES}|\brequest(?:s|ed|ing)?\s*changes\b|:\W*(?:block|fail|reject)`, "i");

/** Whether the lines request changes, in any form a reader would take for that. */
const requestsChanges = (lines: readonly string[]): boolean => {
  const own = lines.filter((line) => !quoted(line));
  return (
    own.some((line) => givesVerdict(line) && REFUSES.test(line.replace(/[`*_~]/g, ""))) ||
    SAID.test(own.map((line) => line.split(MARKUP).join("")).join("\n")) ||
    HEADED.test(own.join("\n").replace(/[`*_~]/g, ""))
  );
};

/** The names of a `**Reviewer:**` line, or `undefined` when one of them is no name. */
function reviewerNames(line: string): string[] | undefined {
  const names = line.split(",").map((name) => name.trim().toLowerCase());
  return names.every(isReviewerName) ? names : undefined;
}

/** The verdict of a text written by hand, when it gives one of the two and nothing in it says the other. */
export function readVerdict(body: string): Disposition | undefined {
  const plain = withoutFences(body.split(/\r?\n/))
    .filter((line) => !quoted(line))
    .map((line) => line.replace(/[`*_~]/g, ""));
  const passes = plain.some((line) => givesVerdict(line) && /:\W*PASS\W*$/i.test(line));
  if (asksForChanges(body) !== undefined) return passes ? undefined : "CHANGES_REQUESTED";
  // "PASS, once it is fixed" is no pass, and neither is one beside another verdict.
  return passes && plain.filter(givesVerdict).length === 1 ? "PASS" : undefined;
}

export interface ChangeRequest {
  /** From a `**Reviewer:**` line. Empty when it has none. */
  reviewers: string[];
  /** Every word that could be a commit's SHA, shortened or not. */
  commits: string[];
}

/**
 * The change request in a comment that is not a record that can be read: written by hand, or with a mistake in it.
 * It says less than a record does, so what it names is all there is to tell which commit and reviewer it is of.
 */
export function asksForChanges(body: string): ChangeRequest | undefined {
  const lines = withoutFences(body.split(/\r?\n/));
  if (!requestsChanges(lines)) return undefined;
  const named = lines.slice(0, HEADER_LINES).flatMap((line) => {
    const [, name, rest] = FIELD.exec(line) ?? [];
    return name?.toLowerCase() === "reviewer" ? [rest ?? ""] : [];
  });
  return {
    reviewers: (named.length === 1 ? reviewerNames(named.join()) : undefined) ?? [],
    commits: [...new Set(body.toLowerCase().match(/\b[0-9a-f]{7,40}\b/g))],
  };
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
    return lines.some((line) => givesVerdict(line) || holdsMark(line)) || requestsChanges(lines)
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
  if (disposition !== "CHANGES_REQUESTED" && material !== undefined && material > 0)
    return malformed(`${disposition} with material issues`);
  const by = field("reviewer");
  const reviewers = by.length === 0 ? [] : by.length === 1 ? reviewerNames(by.join()) : undefined;
  if (reviewers === undefined) return malformed("**Reviewer:** is not one line of names, separated by commas");
  return { kind: "review", disposition, sha, base, material, reviewers };
}
