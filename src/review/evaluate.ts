import { asksForChanges, type ChangeRequest, type Decision, parseRecord, type Review } from "./record.js";

/** What the verdict depends on, already read from GitHub. */
export interface PullState {
  headSha: string;
  base: string;
  open: boolean;
  draft: boolean;
  comments: {
    body: string;
    /** The login of whoever posted it, or "" for an account that is gone. */
    author: string;
    /** Written by someone who can write to the repository. Anyone can comment on a public one. */
    trusted: boolean;
    /** It is or was a record, and was edited after it was posted. */
    voided: boolean;
    /** The texts a voided one has had, as far as GitHub still has them. */
    earlier: string[];
    createdAt: string;
  }[];
  /**
   * Checks on the head, without the gate's own. `conclusion` is empty while one is running. A name can be
   * there more than once, and then every one counts.
   */
  checks: { name: string; conclusion: string }[];
  /** GitHub may leave out the newest of a very long list. */
  commits: string[];
  /** By bots. */
  reviews: { login: string; sha: string }[];
  /** People who can write and whose own GitHub review still requests changes. */
  changesRequested: number;
  /** Other open pull requests with this head. */
  sameHead: number[];
  unresolvedThreads: number;
  behindBy: number;
}

export interface ReviewPolicy {
  /** Checks that must have succeeded on the head: absent or skipped is not a pass. */
  checks: readonly string[];
  /** Bot reviewers (GitHub logins), each of which must have seen the pull request, and its head once changes were requested. */
  bots: readonly string[];
  /**
   * Set when the verdict becomes a commit status: the branch that requires it. A status stays on the commit when
   * its pull request is pointed at another branch, and no event of ours says so, so one into another branch must
   * never earn a success. Nor does one say that a draft became ready: GitHub does not merge a draft whatever its
   * status, so the status leaves that to GitHub.
   */
  statusFor?: string;
}

/** merge: every condition holds. wait: work remains. decide: more rounds will not settle it, a person does. */
export type Verdict = "merge" | "wait" | "decide";

export interface Evaluation {
  verdict: Verdict;
  /** Why not, or for `merge` which record allows it. Never quotes a comment. */
  reasons: string[];
  headSha: string;
}

const PASSING = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);
/** A pull request can choose a check's name: it must not add a line, or a terminal escape, to the reasons. */
const quote = (name: string) => `"${name.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")}"`;
const short = (sha: string) => sha.slice(0, 7);

export function evaluate(pull: PullState, policy: ReviewPolicy): Evaluation {
  const read = records(pull);
  const said = verdicts(pull, read);
  const decide = [...read.malformed.map((why) => `a review record is malformed: ${why}`), ...said.decide];
  if (!pull.open) decide.push("the pull request is not open");
  const wait = [...conditions(pull, policy), ...botGaps(pull, policy, read.changesAsked), ...said.wait];

  const reasons = [...new Set([...decide, ...wait])];
  if (reasons.length === 0)
    return { verdict: "merge", reasons: [`${said.by} of ${short(pull.headSha)}`], headSha: pull.headSha };
  return { verdict: decide.length > 0 ? "decide" : "wait", reasons, headSha: pull.headSha };
}

/** What one reviewer has said so far. */
interface Reviewer {
  /** As a record names it, or `undefined` for whoever posts records that name nobody. */
  name: string | undefined;
  /** Its reviews that reached a verdict, oldest first. */
  reviews: Review[];
  /** Its last review, a failed one too. */
  last: Review;
}

interface Records {
  reviewers: Map<string, Reviewer>;
  /** Change requests that are no record, and that nothing after them has settled. */
  handwritten: (ChangeRequest & { ofHead: boolean })[];
  /** Why the comments since the last record cannot be read. */
  malformed: string[];
  last: Review | Decision | undefined;
  /** A decision covers the head, and settled everything before it. */
  decided: boolean;
  /** Someone has requested changes at some point, on whichever commit. */
  changesAsked: boolean;
}

/**
 * Reads the comments in order. A record of the head settles more than the one it replaces, so what still stands
 * depends on the order:
 *   - a review replaces the same reviewer's review before it, but one of another commit does not take back a
 *     change request on the head;
 *   - a decision on the head replaces everything before it;
 *   - what names no reviewer and is about another commit gives way to any later review of the head, since nobody
 *     could say who has to come back. About the head, it stands: another reviewer's pass is no answer to it.
 */
function records(pull: PullState): Records {
  const out: Records = {
    reviewers: new Map(),
    handwritten: [],
    malformed: [],
    last: undefined,
    decided: false,
    changesAsked: false,
  };
  const trusted = pull.comments
    .filter((c) => c.trusted)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((c) => ({ ...c, record: parseRecord(c.body) }));
  const known = [...pull.commits, ...trusted.flatMap(({ record }) => (record && "sha" in record ? [record.sha] : []))];

  for (const { body, author, voided, earlier, record } of trusted) {
    if (voided || record?.kind === "malformed") {
      // Others can edit a comment, an app among them, and it still shows its author's name. It may no longer read as
      // a record: ignored, a change request edited away would leave the pass before it standing.
      const asked = (voided ? [body, ...earlier] : [body]).flatMap((text) => asksForChanges(text) ?? []);
      out.handwritten.push(...asked.map((a) => ({ ...a, ofHead: aboutHead(a, pull.headSha, known) })));
      out.changesAsked ||= asked.length > 0;
      if (voided) out.malformed.push("it was edited after it was posted; post a new one");
      else if (record?.kind === "malformed") out.malformed.push(record.why);
      continue;
    }
    if (record === undefined) continue;
    out.last = record;
    out.malformed = []; // a later record that can be read replaces it
    const ofHead = record.sha === pull.headSha && record.base === pull.base;
    if (record.kind === "decision") {
      if (!ofHead) continue;
      out.decided = true;
      out.reviewers.clear();
      out.handwritten = [];
      continue;
    }
    out.changesAsked ||= record.disposition === "CHANGES_REQUESTED";
    add(out.reviewers, record, author, pull.headSha);
    if (record.disposition === "NO_VERDICT") continue;
    out.handwritten = out.handwritten.flatMap((asked) => {
      if (asked.ofHead && record.sha !== pull.headSha) return [asked];
      if (asked.reviewers.length === 0) return ofHead && !asked.ofHead ? [] : [asked];
      const reviewers = asked.reviewers.filter((name) => !record.reviewers.includes(name));
      return reviewers.length === 0 ? [] : [{ ...asked, reviewers }];
    });
    if (ofHead)
      for (const [key, { name, last }] of out.reviewers)
        if (name === undefined && last.sha !== pull.headSha) out.reviewers.delete(key);
  }
  return out;
}

function add(reviewers: Records["reviewers"], record: Review, author: string, headSha: string): void {
  const names = record.reviewers.length === 0 ? [undefined] : record.reviewers;
  for (const name of names) {
    const key = name === undefined ? `by ${author}` : name; // a name holds no space
    const reviews = reviewers.get(key)?.reviews ?? [];
    if (requestsChangesOn(headSha, reviews.at(-1)) && record.sha !== headSha) continue;
    reviewers.set(key, {
      name,
      reviews: record.disposition === "NO_VERDICT" ? reviews : [...reviews, record],
      last: record,
    });
  }
}

const requestsChangesOn = (sha: string, review: Review | undefined) =>
  review?.disposition === "CHANGES_REQUESTED" && review.sha === sha;

/** One that names no commit known here is of the head: it cannot be shown to be of another. */
function aboutHead({ commits }: ChangeRequest, headSha: string, known: readonly string[]): boolean {
  const names = (sha: string) => commits.some((commit) => sha.startsWith(commit));
  return names(headSha) || !known.some(names);
}

/** Whether every reviewer's last word allows a merge, and at least one, or a decision, is about the head. */
function verdicts(pull: PullState, { reviewers, handwritten, malformed, last, decided }: Records) {
  const decide = handwritten.map(({ reviewers: names, ofHead }) => {
    if (names.length > 0) return `a change request by ${names.join(", ")} cannot be read: it needs their next review`;
    if (ofHead) return "a change request on the head is not a record: it needs a decision";
    return "a change request on another commit is not a record: it needs a later review of the head";
  });
  const wait: string[] = [];
  const isHead = (review: Review | undefined) => review?.sha === pull.headSha && review.base === pull.base;
  let passed = false;
  let behind = false;
  for (const { name, reviews, last: latest } of reviewers.values()) {
    const who = name ?? "the last review";
    const verdict = reviews.at(-1);
    if (verdict?.disposition === "CHANGES_REQUESTED") {
      const stuck = notConverging(reviews);
      if (verdict.sha !== pull.headSha) {
        if (name === undefined) behind = true;
        else wait.push(`${name} requested changes on ${short(verdict.sha)} and has not passed a commit since`);
      } else if (stuck === undefined) wait.push(`${who} requests changes`);
      else decide.push(`${who} requests changes, and ${stuck}`);
    } else if (isHead(verdict)) passed = true;
    if (latest.sha === pull.headSha && latest.disposition === "NO_VERDICT") wait.push(`${who} reached no verdict`);
  }
  if (decide.length + wait.length === 0 && (behind || !(passed || decided))) {
    if (last !== undefined && last.sha !== pull.headSha)
      wait.push(`the last ${last.kind} is of ${short(last.sha)}, the head is ${short(pull.headSha)}`);
    else if (last !== undefined) wait.push(`the last ${last.kind} was against another base branch`);
    else if (malformed.length === 0) wait.push("no review of record");
  }
  return { decide, wait, by: passed ? "review" : "decision" };
}

/**
 * Two change requests in a row by one reviewer, the later with no fewer material issues: fixes are making new
 * problems as fast as they close old ones. Only across commits: two reviews of one have no fix between
 * them. A record without a count, or a count of none, says nothing either way.
 */
function notConverging(reviews: readonly Review[]): string | undefined {
  const now = reviews.at(-1);
  const before = reviews.findLast((r) => r.sha !== now?.sha);
  if (before?.disposition !== "CHANGES_REQUESTED" || !before.material) return undefined;
  if (!now?.material || now.material < before.material) return undefined;
  return `the count of material issues did not drop (${before.material}, then ${now.material})`;
}

function conditions(pull: PullState, policy: ReviewPolicy): string[] {
  const reasons: string[] = [];
  if (policy.statusFor !== undefined && pull.base !== policy.statusFor)
    reasons.push(`it is not into ${policy.statusFor}, the only branch this status speaks for`);
  if (pull.draft && policy.statusFor === undefined) reasons.push("the pull request is a draft");
  for (const name of policy.checks) {
    const runs = pull.checks.filter((c) => c.name === name);
    if (runs.length === 0) reasons.push(`check ${quote(name)} has not reported`);
    else if (runs.some((c) => c.conclusion === "SKIPPED" || c.conclusion === "NEUTRAL"))
      reasons.push(`check ${quote(name)} did not run`);
  }
  for (const { name, conclusion } of pull.checks) {
    if (conclusion === "") reasons.push(`check ${quote(name)} is running`);
    else if (!PASSING.has(conclusion)) reasons.push(`check ${quote(name)} is ${conclusion}`);
  }
  if (pull.behindBy > 0) reasons.push(`the branch is ${pull.behindBy} commit(s) behind its base`);
  if (pull.unresolvedThreads > 0) reasons.push(`${pull.unresolvedThreads} unresolved review thread(s)`);
  if (pull.changesRequested > 0)
    reasons.push(`${pull.changesRequested} GitHub review(s) request changes: approve or dismiss them`);
  // A commit status belongs to the commit: a verdict for one of them would be shown on all.
  if (pull.sameHead.length > 0)
    reasons.push(`another open pull request has the same head: ${pull.sameHead.map((n) => `#${n}`).join(", ")}`);
  return reasons;
}

/** A bot reviewer must have seen the head once changes were requested: the fix is new code, up to its last commit. */
function botGaps(pull: PullState, policy: ReviewPolicy, fixed: boolean): string[] {
  const seen = (sha: string) => sha === pull.headSha || (!fixed && pull.commits.includes(sha));
  return policy.bots
    .filter((bot) => !pull.reviews.some((r) => r.login === bot && seen(r.sha)))
    .map((bot) =>
      fixed ? `${bot} has not reviewed the head since changes were requested` : `${bot} has not reviewed`,
    );
}
