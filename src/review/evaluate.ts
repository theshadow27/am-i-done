import { type Decision, type Named, namedIn, parseRecord, type Review } from "./record.js";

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
    /** It gives or gave a verdict, and was edited after it was posted. */
    voided: boolean;
    /** Every text a voided one has had, or none when GitHub does not have them all. */
    texts: string[];
    /** When it was posted, or last edited. */
    at: string;
  }[];
  /**
   * Checks on the head, without the gate's own. `conclusion` is empty while one is running. A name can be
   * there more than once, and then every one counts.
   */
  checks: { name: string; conclusion: string }[];
  /** When the head was first pushed to its branch, by GitHub's clock. `undefined` when GitHub cannot say. */
  headPushedAt: string | undefined;
  /** Oldest first. GitHub may leave out the newest of a very long list. */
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
  const decide = said.decide;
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
  /** Verdicts that cannot be read, and that nothing after them has settled. */
  unreadable: (Named & { why: string; at: string })[];
  last: Review | Decision | undefined;
  /** A decision covers the head, and settled everything before it. */
  decided: boolean;
  /** Someone has requested changes at some point, on whichever commit, or may have: a verdict could not be read. */
  changesAsked: boolean;
}

/**
 * Reads the comments in order. What a later one settles:
 *   - a review replaces the same reviewer's review before it, but takes back a change request, or a verdict that
 *     could not be read, only when it is of the same commit or a later one;
 *   - a decision on the head replaces everything before it;
 *   - what names no reviewer gives way to a later review of the head by anyone, once the head is another commit:
 *     nobody could say who has to come back. An unreadable verdict may not say which commit it is of, so there the
 *     head has to have been pushed after it.
 */
function records(pull: PullState): Records {
  const out: Records = {
    reviewers: new Map(),
    unreadable: [],
    last: undefined,
    decided: false,
    changesAsked: false,
  };
  const trusted = pull.comments.filter((c) => c.trusted).sort((a, b) => a.at.localeCompare(b.at));
  for (const { body, author, voided, texts, at } of trusted) {
    const record = parseRecord(body);
    // Others can edit a comment, an app among them, and it still shows its author's name. It may no longer read as
    // a record: ignored, a change request edited away would leave the pass before it standing.
    if (voided || record?.kind === "unreadable") {
      const why = record?.kind === "unreadable" && !voided ? record.why : "it was edited after it was posted";
      out.unreadable.push({ ...namedIn(voided ? texts : [body]), why, at });
      out.changesAsked = true;
      continue;
    }
    if (record === undefined) continue;
    out.last = record;
    const ofHead = record.sha === pull.headSha && record.base === pull.base;
    if (record.kind === "decision") {
      if (!ofHead) continue;
      out.decided = true;
      out.reviewers.clear();
      out.unreadable = [];
      continue;
    }
    out.changesAsked ||= record.disposition === "CHANGES_REQUESTED";
    add(out.reviewers, record, author, pull);
    if (record.disposition === "NO_VERDICT") continue;
    out.unreadable = out.unreadable.flatMap((verdict) => {
      if (verdict.reviewers.length === 0)
        return ofHead && pull.headPushedAt !== undefined && pull.headPushedAt > verdict.at ? [] : [verdict];
      if (!settles(record, verdict.commit, pull)) return [verdict];
      const reviewers = verdict.reviewers.filter((name) => !record.reviewers.includes(name));
      return reviewers.length === 0 ? [] : [{ ...verdict, reviewers }];
    });
    if (ofHead)
      for (const reviewer of out.reviewers.values())
        if (reviewer.name === undefined && reviewer.reviews.at(-1)?.sha !== pull.headSha) reviewer.reviews = [];
  }
  return out;
}

function add(reviewers: Records["reviewers"], record: Review, author: string, pull: PullState): void {
  const names = record.reviewers.length === 0 ? [undefined] : record.reviewers;
  for (const name of names) {
    const key = name === undefined ? `by ${author}` : name; // a name holds no space
    const reviews = reviewers.get(key)?.reviews ?? [];
    const before = reviews.at(-1);
    const takesBack = record.disposition === "PASS" && before?.disposition === "CHANGES_REQUESTED";
    if (takesBack && !settles(record, before.sha, pull)) continue;
    reviewers.set(key, {
      name,
      reviews: record.disposition === "NO_VERDICT" ? reviews : [...reviews, record],
      last: record,
    });
  }
}

/**
 * Whether a review is of the same commit as an earlier verdict or a later one, against the base of now. The head is
 * later than any other. Where nothing shows the order, as when a force push took one of them off the branch, or
 * the verdict does not say its commit, only a review of the head settles it.
 */
function settles({ sha, base }: Review, commit: string | undefined, { headSha, base: now, commits }: PullState) {
  if (base !== now) return false;
  if (sha === headSha) return true;
  if (commit === undefined) return false;
  const at = commits.findIndex((c) => c.startsWith(commit));
  return sha.startsWith(commit) || (at !== -1 && commits.indexOf(sha) > at);
}

/** Whether every reviewer's last word allows a merge, and at least one, or a decision, is about the head. */
function verdicts(pull: PullState, { reviewers, unreadable, last, decided }: Records) {
  const decide = unreadable.map(({ reviewers: names, why }) =>
    names.length > 0
      ? `a verdict by ${names.join(", ")} cannot be read (${why}): it needs their next review`
      : `a verdict cannot be read (${why}): post it as a record and delete it, or post a decision`,
  );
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
    else wait.push("no review of record");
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
