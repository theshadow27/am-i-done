/**
 * The review of record: a pull request comment that says which commit was reviewed and what the
 * verdict is. `scripts/review-pr.ts` writes them; anything else that posts the same header lines is
 * read the same way.
 *
 *   **Disposition:** PASS | CHANGES_REQUESTED      or      **Decision:** merge
 *   **Head:** `<full commit SHA>`
 *   **Base:** `<branch it would merge into>`
 *   **Material:** 3                                 (optional: how many blocking issues)
 */

export const DISPOSITIONS = ["PASS", "CHANGES_REQUESTED"] as const;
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

/** The record a comment holds, or `undefined` when it is an ordinary comment. */
export function parseRecord(body: string): Review | Decision | Malformed | undefined {
  const lines = body.split(/\r?\n/);
  const top = lines.slice(0, HEADER_LINES);
  const field = (name: string) => {
    const prefix = `**${name}:**`;
    return top.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length).trim());
  };
  const dispositions = field("Disposition");
  const decisions = field("Decision");
  if (dispositions.length + decisions.length === 0) return undefined;
  const malformed = (why: string): Malformed => ({ kind: "malformed", why });
  if (dispositions.length + decisions.length > 1) return malformed("more than one disposition or decision");
  const heads = field("Head");
  const sha = heads.length === 1 ? FULL_SHA.exec(heads[0] ?? "")?.[1] : undefined;
  if (sha === undefined) return malformed("no single **Head:** line with a full 40-character SHA");
  const bases = field("Base").map((name) => name.replace(/^`(.*)`$/, "$1"));
  const [base] = bases;
  if (base === undefined || base === "" || bases.length > 1)
    return malformed("no single **Base:** line with the branch");

  if (decisions.length === 1) {
    if (decisions[0] !== "merge") return malformed("the only decision is **Decision:** merge");
    const reason = lines.some((line) => line.trim() !== "" && !/^(\*\*(Decision|Head|Base):\*\*|#)/.test(line));
    return reason ? { kind: "decision", sha, base } : malformed("a decision must give its reason");
  }

  const disposition = DISPOSITIONS.find((d) => d === dispositions[0]);
  if (disposition === undefined) return malformed(`the disposition is not one of ${DISPOSITIONS.join(", ")}`);
  const counts = field("Material");
  if (counts.length > 1 || counts.some((count) => !/^\d+$/.test(count)))
    return malformed("**Material:** is not one whole number");
  const material = counts[0] === undefined ? undefined : Number(counts[0]);
  if (disposition === "PASS" && (material ?? 0) > 0) return malformed("PASS with material issues");
  return { kind: "review", disposition, sha, base, material };
}
