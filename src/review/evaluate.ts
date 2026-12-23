import { type Decision, parseRecord, type Review } from "./record.js";

/** What the verdict depends on, already read from GitHub. */
export interface PullState {
  headSha: string;
  base: string;
  open: boolean;
  draft: boolean;
  /** `trusted`: written by someone who can write to the repository. Anyone can comment on a public one. */
  /** `voided`: it is or was a record, and was edited after it was posted. */
  comments: { body: string; trusted: boolean; voided: boolean; createdAt: string }[];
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
  const { reviews, last, malformed } = records(pull);
  const wait = [...conditions(pull, policy), ...botGaps(pull, policy, reviews)];
  const decide = malformed.map((why) => `a review record is malformed: ${why}`);
  if (!pull.open) decide.push("the pull request is not open");

  if (last === undefined) {
    if (malformed.length === 0) wait.push("no review of record");
  } else if (last.sha !== pull.headSha)
    wait.push(`the last ${last.kind} is of ${short(last.sha)}, the head is ${short(pull.headSha)}`);
  else if (last.base !== pull.base) wait.push(`the last ${last.kind} was against another base branch`);
  else if (last.kind === "review" && last.disposition === "NO_VERDICT") wait.push("the last review reached no verdict");
  else if (last.kind === "review" && last.disposition === "CHANGES_REQUESTED") {
    const stuck = notConverging(reviews);
    if (stuck === undefined) wait.push("the last review requests changes");
    else decide.push(`the last review requests changes, and ${stuck}`);
  }

  const reasons = [...new Set([...decide, ...wait])];
  if (reasons.length === 0)
    return { verdict: "merge", reasons: [`${last?.kind} of ${short(pull.headSha)}`], headSha: pull.headSha };
  return { verdict: decide.length > 0 ? "decide" : "wait", reasons, headSha: pull.headSha };
}

function records(pull: PullState) {
  const reviews: Review[] = [];
  const malformed: string[] = [];
  let last: Review | Decision | undefined;
  const trusted = pull.comments.filter((c) => c.trusted).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const { body, voided } of trusted) {
    // Others can edit a comment, an app among them, and it still shows its author's name. It may no longer read as
    // a record: ignored, a change request edited away would leave the pass before it standing.
    if (voided) {
      malformed.push("it was edited after it was posted; post a new one");
      continue;
    }
    const record = parseRecord(body);
    if (record === undefined) continue;
    if (record.kind === "malformed") {
      malformed.push(record.why);
      continue;
    }
    if (record.kind === "review") reviews.push(record);
    last = record;
    malformed.length = 0; // a later record that can be read replaces it
  }
  return { reviews, last, malformed };
}

/**
 * Two change requests in a row, the later with no fewer material issues: fixes are making new
 * problems as fast as they close old ones. Only across commits: two reviews of one have no fix between
 * them. A record without a count, or a count of none, says nothing either way.
 */
function notConverging(reviews: readonly Review[]): string | undefined {
  const verdicts = reviews.filter((r) => r.disposition !== "NO_VERDICT");
  const now = verdicts.at(-1);
  const before = verdicts.findLast((r) => r.sha !== now?.sha);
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
function botGaps(pull: PullState, policy: ReviewPolicy, reviews: readonly Review[]): string[] {
  const fixed = reviews.some((r) => r.disposition === "CHANGES_REQUESTED");
  const seen = (sha: string) => sha === pull.headSha || (!fixed && pull.commits.includes(sha));
  return policy.bots
    .filter((bot) => !pull.reviews.some((r) => r.login === bot && seen(r.sha)))
    .map((bot) =>
      fixed ? `${bot} has not reviewed the head since changes were requested` : `${bot} has not reviewed`,
    );
}
