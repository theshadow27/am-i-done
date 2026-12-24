import { describe, expect, it } from "bun:test";

import { evaluate, type PullState } from "./evaluate.js";
import { type Disposition, reviewHeader } from "./record.js";

const OLD = "1".repeat(40);
const HEAD = "2".repeat(40);
const BOT = "review-bot";
const policy = { checks: ["gate"], bots: [] };

let clock = 0;
const now = () => new Date(Date.UTC(2026, 0, 1) + 1000 * clock++).toISOString();
const comment = (body: string, trusted = true, author = "owner") => ({
  body,
  author,
  trusted,
  voided: false,
  texts: [] as string[],
  at: now(),
});
const review = (disposition: Disposition, sha: string, material: number) =>
  comment(reviewHeader(disposition, sha, "main", material).join("\n"));
const by = (reviewer: string, disposition: Disposition, sha = HEAD) => {
  const material = disposition === "CHANGES_REQUESTED" ? 1 : 0;
  return comment(reviewHeader(disposition, sha, "main", material, reviewer.split(", ")).join("\n"));
};
const decision = (sha: string) =>
  comment(`**Decision:** merge\n**Head:** ${sha}\n**Base:** main\n\nThe finding is wrong.`);

const pull = (over: Partial<PullState> = {}): PullState => ({
  headSha: HEAD,
  base: "main",
  open: true,
  draft: false,
  comments: [review("PASS", HEAD, 0)],
  checks: [{ name: "gate", conclusion: "SUCCESS" }],
  headPushedAt: undefined,
  commits: [OLD, HEAD],
  reviews: [],
  changesRequested: 0,
  sameHead: [],
  unresolvedThreads: 0,
  behindBy: 0,
  ...over,
});

describe("evaluate", () => {
  it("allows a merge when every condition holds, and names the record", () => {
    expect(evaluate(pull(), policy)).toEqual({ verdict: "merge", reasons: ["review of 2222222"], headSha: HEAD });
  });

  it.each<[string, Partial<PullState>, string]>([
    ["no review", { comments: [] }, "no review of record"],
    ["a pass of an older commit", { comments: [review("PASS", OLD, 0)] }, "the last review is of 1111111"],
    ["a review against another base", { base: "release" }, "another base branch"],
    ["a change request", { comments: [review("CHANGES_REQUESTED", HEAD, 1)] }, "requests changes"],
    ["a draft", { draft: true }, "draft"],
    ["a required check that is absent", { checks: [] }, 'check "gate" has not reported'],
    ["a required check that was skipped", { checks: [{ name: "gate", conclusion: "SKIPPED" }] }, "did not run"],
    ["a required check that is running", { checks: [{ name: "gate", conclusion: "" }] }, "is running"],
    [
      "another check that failed",
      {
        checks: [
          { name: "gate", conclusion: "SUCCESS" },
          { name: "scan", conclusion: "FAILURE" },
        ],
      },
      'check "scan" is FAILURE',
    ],
    ["a branch behind its base", { behindBy: 2 }, "2 commit(s) behind"],
    ["a GitHub review that requests changes", { changesRequested: 1 }, "1 GitHub review(s) request changes"],
    ["another open pull request with this head", { sameHead: [8, 9] }, "same head: #8, #9"],
    ["an open thread", { unresolvedThreads: 1 }, "1 unresolved"],
  ])("waits for %s", (_name, over, why) => {
    const result = evaluate(pull(over), policy);
    expect(result.verdict).toBe("wait");
    expect(result.reasons).toEqual([expect.stringContaining(why)]);
  });

  it("waits when one of two checks with the same name failed, in either order, and says so once", () => {
    const [good, bad] = [
      { name: "gate", conclusion: "SUCCESS" },
      { name: "gate", conclusion: "FAILURE" },
    ];
    for (const checks of [
      [good, bad],
      [bad, good],
      [bad, good, bad],
    ])
      expect(evaluate(pull({ checks }), policy)).toMatchObject({
        verdict: "wait",
        reasons: ['check "gate" is FAILURE'],
      });
  });

  it("speaks as a status for one branch only, and leaves drafts to GitHub", () => {
    const status = { ...policy, statusFor: "main" };
    expect(evaluate(pull({ draft: true }), status).verdict).toBe("merge");
    // The review and the checks are all of this base: pointed at main later, it must not bring a success along.
    const release = { base: "release", comments: [comment(reviewHeader("PASS", HEAD, "release", 0).join("\n"))] };
    expect(evaluate(pull(release), policy).verdict).toBe("merge");
    expect(evaluate(pull(release), status)).toMatchObject({
      verdict: "wait",
      reasons: [expect.stringContaining("not into main")],
    });
  });

  it("lets another check be skipped", () => {
    const checks = [
      { name: "gate", conclusion: "SUCCESS" },
      { name: "docs", conclusion: "SKIPPED" },
    ];
    expect(evaluate(pull({ checks }), policy).verdict).toBe("merge");
  });

  it("does not count a record from someone who cannot write to the repository", () => {
    const comments = [comment(reviewHeader("PASS", HEAD, "main", 0).join("\n"), false)];
    expect(evaluate(pull({ comments }), policy).reasons).toEqual(["no review of record"]);
  });

  it("uses the newest record, whatever order the comments come in", () => {
    const pass = review("PASS", HEAD, 0);
    const later = review("CHANGES_REQUESTED", HEAD, 1);
    expect(evaluate(pull({ comments: [later, pass] }), policy).verdict).toBe("wait");
  });

  it("asks a person when the count of issues does not drop, and only then", () => {
    const rounds = (before: number, now: number) =>
      evaluate(
        pull({ comments: [review("CHANGES_REQUESTED", OLD, before), review("CHANGES_REQUESTED", HEAD, now)] }),
        policy,
      );
    expect(rounds(3, 1).verdict).toBe("wait");
    expect(rounds(3, 3).verdict).toBe("decide");
    expect(rounds(3, 4).reasons).toEqual([expect.stringContaining("did not drop (3, then 4)")]);
    const uncounted = comment(`**Disposition:** CHANGES_REQUESTED\n**Head:** ${HEAD}\n**Base:** main`);
    const comments = [review("CHANGES_REQUESTED", OLD, 1), uncounted];
    expect(evaluate(pull({ comments }), policy).verdict).toBe("wait");
  });

  it("takes a decision over a change request, for that commit only", () => {
    const changes = review("CHANGES_REQUESTED", HEAD, 1);
    expect(evaluate(pull({ comments: [changes, decision(HEAD)] }), policy)).toMatchObject({
      verdict: "merge",
      reasons: ["decision of 2222222"],
    });
    expect(evaluate(pull({ comments: [changes, decision(OLD)] }), policy).verdict).toBe("wait");
  });

  it("a decision does not stand in for the checks", () => {
    expect(evaluate(pull({ comments: [decision(HEAD)], checks: [] }), policy).verdict).toBe("wait");
  });

  it("asks a person only about change requests on different commits, and only when they count something", () => {
    const rounds = (...comments: PullState["comments"]) => evaluate(pull({ comments }), policy).verdict;
    const changes = (sha: string, material: number) => review("CHANGES_REQUESTED", sha, material);
    expect(rounds(changes(HEAD, 1), changes(HEAD, 1))).toBe("wait");
    expect(rounds(changes(OLD, 0), changes(HEAD, 0))).toBe("wait");
    expect(rounds(changes(OLD, 0), changes(HEAD, 1))).toBe("wait");
    expect(rounds(changes(OLD, 1), changes(HEAD, 1), changes(HEAD, 1))).toBe("decide");
    expect(rounds(changes(OLD, 1), review("NO_VERDICT", HEAD, 0), changes(HEAD, 1))).toBe("decide");
  });

  it("does not allow a merge on a review that reached no verdict, nor count it as a change request", () => {
    const comments = [review("CHANGES_REQUESTED", OLD, 1), review("NO_VERDICT", HEAD, 0)];
    expect(evaluate(pull({ comments }), policy)).toMatchObject({
      verdict: "wait",
      reasons: ["the last review reached no verdict"],
    });
    const after = [review("PASS", HEAD, 0), review("NO_VERDICT", HEAD, 0)];
    expect(evaluate(pull({ comments: after }), policy).verdict).toBe("wait");
  });

  it("keeps a check's name from adding a line or a terminal escape", () => {
    const checks = [
      { name: "gate", conclusion: "SUCCESS" },
      { name: "x\n#7: merge\u001b[2J\u202e", conclusion: "FAILURE" },
    ];
    expect(evaluate(pull({ checks }), policy).reasons).toEqual(['check "x #7: merge [2J " is FAILURE']);
  });

  it("asks a person about a change request buried under text, and does not fall back to the pass before it", () => {
    const buried = `${"text\n".repeat(8)}${reviewHeader("CHANGES_REQUESTED", HEAD, "main", 1).join("\n")}`;
    expect(evaluate(pull({ comments: [review("PASS", HEAD, 0), comment(buried)] }), policy).verdict).toBe("decide");
  });

  it("asks a person about a later change request written another way", () => {
    for (const body of ["__Disposition:__ CHANGES_REQUESTED", "- Disposition: CHANGES_REQUESTED"])
      expect(evaluate(pull({ comments: [review("PASS", HEAD, 0), comment(body)] }), policy).verdict).toBe("decide");
  });

  describe("with a verdict that cannot be read", () => {
    const pass = () => review("PASS", HEAD, 0);
    const run = (comments: PullState["comments"], over: Partial<PullState> = {}) =>
      evaluate(pull({ comments, ...over }), policy);
    const verdict = (...comments: PullState["comments"]) => run(comments).verdict;

    it.each([
      "**Disposition:** LGTM",
      "Verdict: CHANGES_REQUESTED",
      "## Verdict\n\nRequest changes",
      "Verdict: PASS. The changes requested in round 1 are in.",
    ])("asks a person about %j, whatever review of that head comes before or after it", (body) => {
      expect(verdict(pass(), comment(body))).toBe("decide");
      expect(verdict(comment(body), pass())).toBe("decide");
      expect(verdict(comment(body), by("claude, codex", "PASS"))).toBe("decide");
    });

    it("says why, and what settles it", () => {
      expect(run([comment("**Disposition:** LGTM"), pass()]).reasons).toEqual([
        "a verdict cannot be read (no single **Head:** line with a full 40-character SHA): post it as a record and delete it, or post a decision",
      ]);
    });

    it("gives way to a decision on the head, and to its own deletion", () => {
      const unread = comment("Verdict: CHANGES_REQUESTED");
      expect(verdict(unread, decision(HEAD))).toBe("merge");
      expect(verdict(unread, decision(OLD), pass())).toBe("decide");
      expect(verdict(pass())).toBe("merge");
    });

    it("gives way to a review of a head that was pushed after it, by anyone, and to no other", () => {
      const before = now();
      const unread = comment("Verdict: CHANGES_REQUESTED");
      const headPushedAt = now();
      expect(run([unread, by("claude", "PASS")], { headPushedAt }).verdict).toBe("merge");
      expect(run([unread, review("PASS", OLD, 0)], { headPushedAt }).verdict).toBe("decide");
      expect(run([unread, review("NO_VERDICT", HEAD, 0)], { headPushedAt }).verdict).toBe("decide");
      expect(run([unread, pass()], { headPushedAt: before }).verdict).toBe("decide");
      expect(run([unread, pass()], { headPushedAt: unread.at }).verdict).toBe("decide");
      expect(run([unread, pass()], { headPushedAt: undefined }).verdict).toBe("decide");
    });

    it("gives way to a record by the reviewer it names, of the same commit or a later one", () => {
      const between = "3".repeat(40);
      const commits = [OLD, between, HEAD];
      const unread = (at: string) => comment(`Verdict: no\n**Head:** ${at.slice(0, 7)}\n**Reviewer:** codex, claude`);
      const both = (sha: string) => by("claude, codex", "PASS", sha);
      expect(run([unread(HEAD), by("claude", "PASS")], { commits })).toMatchObject({
        verdict: "decide",
        reasons: [
          "a verdict by codex cannot be read (a record must start its comment, below at most a heading): it needs their next review",
        ],
      });
      expect(run([unread(HEAD), both(HEAD)], { commits }).verdict).toBe("merge");
      expect(run([unread(between), both(between), pass()], { commits }).verdict).toBe("merge");
      expect(run([unread(OLD), both(between), pass()], { commits }).verdict).toBe("merge");
      expect(run([unread(between), both(OLD), pass()], { commits }).verdict).toBe("decide");
      expect(run([unread(HEAD), both(OLD), pass()], { commits }).verdict).toBe("decide");
      // One that says no commit may be of any: only a review of the head is surely no older.
      const nowhere = comment("Verdict: no\n**Reviewer:** codex");
      expect(run([nowhere, both(between), pass()], { commits }).verdict).toBe("decide");
      expect(run([nowhere, both(HEAD)], { commits }).verdict).toBe("merge");
    });

    it("does nothing in a stranger's comment, or as ordinary text", () => {
      expect(verdict(pass(), { ...comment("Verdict: CHANGES_REQUESTED"), trusted: false })).toBe("merge");
      expect(verdict(pass(), comment("The verdict: we wait for the changes requested upstream."))).toBe("merge");
      expect(verdict(pass(), comment("thanks"))).toBe("merge");
    });

    it("takes an edited record for one, even when it was edited away", () => {
      const record = by("codex", "CHANGES_REQUESTED");
      const edited = { ...comment("never mind"), voided: true, texts: ["never mind", record.body] };
      expect(run([by("claude", "PASS"), edited]).reasons).toEqual([
        "a verdict by codex cannot be read (it was edited after it was posted): it needs their next review",
      ]);
      expect(verdict(edited, by("claude", "PASS"))).toBe("decide");
      expect(verdict(edited, by("claude", "PASS"), by("codex", "PASS"))).toBe("merge");
      expect(verdict({ ...pass(), voided: true })).toBe("decide");
    });

    it("asks a bot reviewer to look again, since it may have requested changes", () => {
      const comments = [comment("Verdict: no\n**Reviewer:** codex"), by("codex", "PASS")];
      const seen = pull({ comments, reviews: [{ login: BOT, sha: OLD }] });
      expect(evaluate(seen, { ...policy, bots: [BOT] }).reasons).toEqual([
        expect.stringContaining("since changes were requested"),
      ]);
    });
  });

  describe("with more than one reviewer", () => {
    const result = (...comments: PullState["comments"]) => evaluate(pull({ comments }), policy);

    it("does not let one's pass cover the other's change request, in either order", () => {
      const waits = { verdict: "wait", reasons: ["codex requests changes"] };
      expect(result(by("claude", "PASS"), by("codex", "CHANGES_REQUESTED"))).toMatchObject(waits);
      expect(result(by("codex", "CHANGES_REQUESTED"), by("claude", "PASS"))).toMatchObject(waits);
    });

    it("lets a reviewer's later verdict on the same head replace its own", () => {
      expect(result(by("codex", "CHANGES_REQUESTED"), by("codex", "PASS")).verdict).toBe("merge");
      expect(result(by("codex", "PASS"), by("Codex", "CHANGES_REQUESTED")).verdict).toBe("wait");
    });

    it("does not let a review of another commit take back a change request on the head", () => {
      const asked = by("codex", "CHANGES_REQUESTED");
      const late = by("codex", "PASS", OLD);
      expect(result(asked, late, by("claude", "PASS")).reasons).toEqual(["codex requests changes"]);
    });

    it("does not let a review of an earlier commit take back a change request on a later one", () => {
      const between = "3".repeat(40);
      const asked = by("codex", "CHANGES_REQUESTED", between);
      const rest = [by("codex", "PASS", OLD), by("claude", "PASS")];
      const stands = ["codex requested changes on 3333333 and has not passed a commit since"];
      const reasons = (commits: string[], ...comments: PullState["comments"]) =>
        evaluate(pull({ comments, commits }), policy).reasons;
      expect(reasons([OLD, between, HEAD], asked, ...rest)).toEqual(stands);
      // A force push took one of them off the branch, and the order with it. The head is later than both.
      expect(reasons([OLD, HEAD], asked, ...rest)).toEqual(stands);
      expect(reasons([between, HEAD], asked, ...rest)).toEqual(stands);
      expect(reasons([OLD, HEAD], asked, by("codex", "PASS"))).toEqual(["review of 2222222"]);
      expect(reasons([HEAD], asked, by("codex", "PASS", between), by("claude", "PASS"))).toEqual(["review of 2222222"]);
    });

    it("does not let a review against another base take back a change request", () => {
      const release = comment(reviewHeader("PASS", HEAD, "release", 0, ["codex"]).join("\n"));
      expect(result(by("codex", "CHANGES_REQUESTED"), release, by("claude", "PASS")).reasons).toEqual([
        "codex requests changes",
      ]);
    });

    it("counts a change request on the head whatever branch it was read against", () => {
      const release = comment(reviewHeader("CHANGES_REQUESTED", HEAD, "release", 1, ["codex"]).join("\n"));
      expect(result(release, by("claude", "PASS")).reasons).toEqual(["codex requests changes"]);
    });

    it("keeps a request on the head against another base that follows one on an earlier commit", () => {
      const earlier = review("CHANGES_REQUESTED", OLD, 1);
      const other = comment(reviewHeader("CHANGES_REQUESTED", HEAD, "release", 1).join("\n"));
      expect(result(earlier, other, by("claude", "PASS")).verdict).toBe("decide");
    });

    it("takes the record of a run by several for each of them", () => {
      const both = by("claude, codex", "CHANGES_REQUESTED");
      expect(result(both, by("claude", "PASS")).reasons).toEqual(["codex requests changes"]);
      expect(result(both, by("claude", "PASS"), by("codex", "PASS")).verdict).toBe("merge");
    });

    it("needs whoever requested changes on an earlier commit to pass a later one", () => {
      const asked = by("codex", "CHANGES_REQUESTED", OLD);
      expect(result(asked, by("claude", "PASS"))).toMatchObject({
        verdict: "wait",
        reasons: ["codex requested changes on 1111111 and has not passed a commit since"],
      });
      expect(result(asked, by("codex", "PASS")).verdict).toBe("merge");
      const between = "3".repeat(40);
      const comments = [asked, by("codex", "PASS", between), by("claude", "PASS")];
      expect(evaluate(pull({ comments, commits: [OLD, between, HEAD] }), policy).verdict).toBe("merge");
    });

    it("lets an older pass stand beside a pass of the head, but not in place of one", () => {
      expect(result(by("codex", "PASS", OLD), by("claude", "PASS")).verdict).toBe("merge");
      expect(result(by("claude", "PASS"), by("codex", "PASS", OLD)).verdict).toBe("merge");
      expect(result(by("claude", "PASS", OLD), by("codex", "PASS", OLD)).reasons).toEqual([
        "the last review is of 1111111, the head is 2222222",
      ]);
    });

    it("does not take a reviewer that failed for one that passed or withdrew", () => {
      const failed = by("codex", "NO_VERDICT");
      expect(result(by("claude", "PASS"), failed).reasons).toEqual(["codex reached no verdict"]);
      expect(result(by("codex", "NO_VERDICT", OLD), by("claude", "PASS")).verdict).toBe("merge");
      const asked = by("codex", "CHANGES_REQUESTED", OLD);
      expect(result(asked, by("codex", "NO_VERDICT"), by("claude", "PASS")).verdict).toBe("wait");
      expect(result(failed, by("codex", "PASS")).verdict).toBe("merge");
    });

    it("lets a decision settle them all, for that commit only", () => {
      const asked = by("codex", "CHANGES_REQUESTED");
      expect(result(asked, decision(HEAD))).toMatchObject({ verdict: "merge", reasons: ["decision of 2222222"] });
      expect(result(by("claude", "PASS"), asked, decision(OLD)).verdict).toBe("wait");
      expect(result(decision(HEAD), by("codex", "CHANGES_REQUESTED")).verdict).toBe("wait");
    });

    it("counts whether issues go down for each reviewer alone", () => {
      const first = by("claude", "CHANGES_REQUESTED", OLD);
      expect(result(first, by("claude", "PASS"), by("codex", "CHANGES_REQUESTED")).verdict).toBe("wait");
      expect(result(first, by("codex", "PASS"), by("claude", "CHANGES_REQUESTED"))).toMatchObject({
        verdict: "decide",
        reasons: ["claude requests changes, and the count of material issues did not drop (1, then 1)"],
      });
    });

    it("tells unnamed records apart by who posted them", () => {
      const unnamed = (author: string, disposition: Disposition, sha = HEAD) => ({
        ...review(disposition, sha, disposition === "CHANGES_REQUESTED" ? 1 : 0),
        author,
      });
      const waits = ["the last review requests changes"];
      expect(result(unnamed("owner", "CHANGES_REQUESTED"), unnamed("writer", "PASS")).reasons).toEqual(waits);
      expect(result(unnamed("owner", "CHANGES_REQUESTED"), by("claude", "PASS")).reasons).toEqual(waits);
      expect(result(unnamed("owner", "CHANGES_REQUESTED"), unnamed("owner", "PASS")).verdict).toBe("merge");
      // Nothing says who would have to come back, so a later review of the head settles an earlier commit's.
      expect(result(unnamed("owner", "CHANGES_REQUESTED", OLD), unnamed("writer", "PASS")).verdict).toBe("merge");
      expect(result(unnamed("writer", "PASS"), unnamed("owner", "CHANGES_REQUESTED", OLD)).reasons).toEqual([
        "the last review is of 1111111, the head is 2222222",
      ]);
      // A crash since then does not renew the earlier request.
      const crashed = [unnamed("owner", "CHANGES_REQUESTED", OLD), unnamed("owner", "NO_VERDICT")];
      expect(result(...crashed, unnamed("writer", "PASS")).reasons).toEqual(["the last review reached no verdict"]);
    });
  });

  it("gives an unreadable verdict as the reason, not also that there is none", () => {
    const { reasons } = evaluate(pull({ comments: [comment("**Disposition:** LGTM")] }), policy);
    expect(reasons).toEqual([expect.stringContaining("cannot be read")]);
  });

  it("never allows a pull request that is not open", () => {
    expect(evaluate(pull({ open: false }), policy).verdict).toBe("decide");
  });

  describe("with a bot reviewer", () => {
    const withBot = { ...policy, bots: [BOT] };
    const seen = (sha: string) => [{ login: BOT, sha }];
    const fixed = [review("CHANGES_REQUESTED", OLD, 1), review("PASS", HEAD, 0)];

    it("needs its review of any commit when nothing was sent back", () => {
      expect(evaluate(pull(), withBot).reasons).toEqual(["review-bot has not reviewed"]);
      expect(evaluate(pull({ reviews: seen(OLD) }), withBot).verdict).toBe("merge");
    });

    it("does not take its review of a commit between the change request and the head", () => {
      const between = "3".repeat(40);
      const commits = [OLD, between, HEAD];
      expect(evaluate(pull({ comments: fixed, commits, reviews: seen(between) }), withBot).reasons).toEqual([
        "review-bot has not reviewed the head since changes were requested",
      ]);
      expect(evaluate(pull({ comments: fixed, commits, reviews: seen(HEAD) }), withBot).verdict).toBe("merge");
    });

    it("needs its review of the head once changes were requested", () => {
      expect(evaluate(pull({ comments: fixed, reviews: seen(OLD) }), withBot).reasons).toEqual([
        expect.stringContaining("since changes were requested"),
      ]);
      expect(evaluate(pull({ comments: fixed, reviews: seen(HEAD) }), withBot).verdict).toBe("merge");
    });

    it("takes its review of the head once changes requested on that commit were overruled or withdrawn", () => {
      const changes = review("CHANGES_REQUESTED", HEAD, 1);
      const verdict = (after: PullState["comments"], sha = HEAD) =>
        evaluate(pull({ comments: [changes, ...after], reviews: seen(sha) }), withBot).verdict;
      expect(verdict([decision(HEAD)])).toBe("merge");
      expect(verdict([review("PASS", HEAD, 0)])).toBe("merge");
      expect(verdict([decision(HEAD)], OLD)).toBe("wait");
      expect(verdict([decision(OLD)])).toBe("wait");
      expect(verdict([])).toBe("wait");
    });

    it("needs its review of the head after a force push dropped the reviewed commit", () => {
      const other = "3".repeat(40);
      const pushed = { comments: fixed, commits: [other, HEAD] };
      expect(evaluate(pull({ ...pushed, reviews: seen(other) }), withBot).verdict).toBe("wait");
      expect(evaluate(pull({ ...pushed, reviews: seen(HEAD) }), withBot).verdict).toBe("merge");
    });

    it("counts a review of the head that is past the end of GitHub's commit list", () => {
      expect(evaluate(pull({ commits: [OLD], reviews: seen(HEAD) }), withBot).verdict).toBe("merge");
      expect(evaluate(pull({ comments: fixed, commits: [OLD], reviews: seen(HEAD) }), withBot).verdict).toBe("merge");
    });
  });
});
