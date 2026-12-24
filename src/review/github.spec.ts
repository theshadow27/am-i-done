import { describe, expect, it } from "bun:test";

import { evaluate } from "./evaluate.js";
import { type Gh, GhError, readPull, STATUS_CONTEXT, WORKFLOW_FILE } from "./github.js";
import { reviewHeader } from "./record.js";

const HEAD = "2".repeat(40);
const run = (name: string, conclusion: string | null, file: string | null = "ci.yml") => ({
  __typename: "CheckRun",
  name,
  status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
  conclusion,
  checkSuite: {
    workflowRun: file === null ? null : { workflow: { resourcePath: `/example/repo/actions/workflows/${file}` } },
  },
});
const user = (login: string) => ({ __typename: "User", login });
const bot = (login: string) => ({ __typename: "Bot", login });
const note = (body: string, author: ReturnType<typeof user> | null, texts?: (string | null)[]) => ({
  body,
  createdAt: "2026-01-01T00:00:00Z",
  lastEditedAt: texts === undefined ? null : "2026-01-02T00:00:00Z",
  userContentEdits:
    texts === undefined ? null : { pageInfo: { hasNextPage: false }, nodes: texts.map((diff) => ({ diff })) },
  author,
});
const checks = [
  run("gate", "SUCCESS"),
  run("evaluate", null, WORKFLOW_FILE),
  { __typename: "StatusContext", context: STATUS_CONTEXT, state: "PENDING" },
  { __typename: "StatusContext", context: "deploy", state: "PENDING" },
  { __typename: "StatusContext", context: "scan", state: "SUCCESS" },
];
const view = {
  headRefOid: HEAD,
  baseRefName: "release/1",
  headRefName: "fix/it",
  headRepository: { name: "fork" },
  headRepositoryOwner: { login: "someone" },
  state: "OPEN",
  isDraft: false,
  commits: [{ oid: HEAD }],
};
const page = (nodes: unknown[], endCursor: string | null = null, hasNextPage = endCursor !== null) => ({
  data: { repository: { found: { items: { pageInfo: { hasNextPage, endCursor }, nodes } } } },
});

interface Replies {
  view?: unknown;
  checks?: unknown[] | null;
  threads?: unknown[];
  comments?: unknown[];
  reviews?: unknown[];
  compare?: unknown;
  open?: string;
  /** The branch's log, as `--jq` prints it. */
  activity?: string;
  permission?: (login: string) => string;
}
function fakeGh(replies: Replies = {}) {
  const calls: string[][] = [];
  const pages = {
    reviewThreads: [...(replies.threads ?? [page([])])],
    comments: [page(replies.comments ?? [])],
    reviews: [page(replies.reviews ?? [])],
  };
  const gh: Gh = async (args) => {
    calls.push([...args]);
    if (args[0] === "pr") return JSON.stringify(replies.view ?? view);
    if (args[1] === "graphql") {
      if (args[3]?.includes("items:contexts(")) {
        const rollup = replies.checks === null ? null : page(replies.checks ?? checks).data.repository.found;
        return JSON.stringify({ data: { repository: { found: { rollup } } } });
      }
      if (args[3]?.includes("items:reviewThreads(")) return JSON.stringify(pages.reviewThreads.shift());
      return JSON.stringify((args[3]?.includes("items:comments(") ? pages.comments : pages.reviews).shift());
    }
    if (args[2]?.includes("/activity?")) return replies.activity ?? "";
    if (args[1] === "--paginate") return replies.open ?? "7\n";
    const login = /collaborators\/(.*)\/permission/.exec(args[1] ?? "")?.[1];
    if (login !== undefined) return JSON.stringify({ permission: replies.permission?.(login) ?? "none" });
    return JSON.stringify(replies.compare ?? { behind_by: 0 });
  };
  const asked = () => calls.flatMap((c) => /collaborators\/(.*)\/permission/.exec(c[1] ?? "")?.[1] ?? []);
  return { gh, calls, asked };
}

describe("readPull", () => {
  it("reads the pull request, leaving out the gate's own status and jobs", async () => {
    const { gh, calls } = fakeGh({
      compare: { behind_by: 4 },
      comments: [note("hi", user("someone"), ["hello", "hi"])],
      reviews: [
        { state: "COMMENTED", author: bot("review-bot"), commit: { oid: HEAD } },
        { state: "COMMENTED", author: bot("review-bot"), commit: null },
        { state: "DISMISSED", author: bot("review-bot"), commit: { oid: HEAD } },
        { state: "COMMENTED", author: user("review-bot"), commit: { oid: HEAD } },
        { state: "COMMENTED", author: null, commit: null },
      ],
    });
    expect(await readPull(gh, "example/repo", 7)).toEqual({
      headSha: HEAD,
      base: "release/1",
      open: true,
      draft: false,
      comments: [
        {
          ...{ body: "hi", author: "someone", trusted: false, voided: false, texts: [] },
          at: "2026-01-02T00:00:00Z",
        },
      ],
      checks: [
        { name: "gate", conclusion: "SUCCESS" },
        { name: "deploy", conclusion: "" },
        { name: "scan", conclusion: "SUCCESS" },
      ],
      headPushedAt: undefined,
      commits: [HEAD],
      reviews: [
        { login: "review-bot", sha: HEAD },
        { login: "review-bot", sha: "" },
      ],
      changesRequested: 0,
      sameHead: [],
      unresolvedThreads: 0,
      behindBy: 4,
    });
    expect(calls).toContainEqual(["api", `repos/example/repo/compare/refs%2Fheads%2Frelease%2F1...${HEAD}`]);
  });

  describe("when the head was pushed", () => {
    const pushed = async (over: Replies) => (await readPull(fakeGh(over).gh, "example/repo", 7)).headPushedAt;

    it("is the first time its branch was at it, in the repository the branch is in", async () => {
      const { gh, calls } = fakeGh({
        activity: "2026-01-03T00:00:00Z force_push\n2026-01-02T00:00:00Z push\n2026-01-04T00:00:00Z branch_creation\n",
      });
      expect((await readPull(gh, "example/repo", 7)).headPushedAt).toBe("2026-01-02T00:00:00Z");
      const [call] = calls.filter((c) => c[2]?.includes("/activity?"));
      expect(call?.[2]).toBe("repos/someone/fork/activity?ref=refs%2Fheads%2Ffix%2Fit&per_page=100");
      expect(call?.at(-1)).toBe(`.[] | select(.after == "${HEAD}") | "\\(.timestamp) \\(.activity_type)"`);
    });

    it("is not known when the branch began with it, the log does not say, or the fork is gone", async () => {
      expect(await pushed({ activity: "2026-01-02T00:00:00Z branch_creation\n2026-01-03T00:00:00Z push\n" })).toBe(
        undefined,
      );
      expect(await pushed({ activity: "" })).toBe(undefined);
      expect(await pushed({ activity: "<html> push" })).toBe(undefined);
      const activity = "2026-01-02T00:00:00Z push";
      expect(await pushed({ activity, view: { ...view, headRepository: null } })).toBe(undefined);
      expect(await pushed({ activity, view: { ...view, headRepositoryOwner: null } })).toBe(undefined);
    });

    it("is not known when the token may not read the log, and throws on any other failure", async () => {
      const failing = (message: string) => {
        const { gh: plain } = fakeGh();
        const gh: Gh = async (args) => {
          if (args[2]?.includes("/activity?")) throw new GhError(message);
          return plain(args);
        };
        return readPull(gh, "example/repo", 7);
      };
      expect((await failing("HTTP 403")).headPushedAt).toBe(undefined);
      expect((await failing("HTTP 404")).headPushedAt).toBe(undefined);
      await expect(failing("HTTP 502")).rejects.toThrow("HTTP 502");
    });
  });

  it("reads a commit with no checks yet", async () => {
    const { gh } = fakeGh({ checks: null });
    expect((await readPull(gh, "example/repo", 7)).checks).toEqual([]);
  });

  // What GitHub's rollup held for real commits: two jobs of one workflow that share a name are both in it, and
  // when a failed job was rerun, only the new attempt is, in the same check suite.
  describe("with more than one check of a name", () => {
    const conclusions = async (...list: unknown[]) =>
      (await readPull(fakeGh({ checks: list }).gh, "example/repo", 7)).checks.map((c) => c.conclusion);

    it("keeps both of two jobs in one workflow, in either order", async () => {
      expect(await conclusions(run("test", "FAILURE"), run("test", "SUCCESS"))).toEqual(["FAILURE", "SUCCESS"]);
      expect(await conclusions(run("test", "SUCCESS"), run("test", "FAILURE"))).toEqual(["SUCCESS", "FAILURE"]);
    });

    it("keeps the jobs of two workflow files, and an app's", async () => {
      const list = [run("test", "FAILURE", "a.yml"), run("test", "SUCCESS", "b.yml"), run("test", "SUCCESS", null)];
      expect(await conclusions(...list)).toEqual(["FAILURE", "SUCCESS", "SUCCESS"]);
    });

    it("has only the new attempt after a rerun, which counts as running until it completes", async () => {
      expect(await conclusions(run("test", null))).toEqual([""]);
      expect(await conclusions({ ...run("test", "FAILURE"), status: "QUEUED" })).toEqual([""]);
      expect(await conclusions({ ...run("test", null), status: "COMPLETED" })).toEqual([""]);
      expect(await conclusions(run("test", "SUCCESS"))).toEqual(["SUCCESS"]);
    });
  });

  it("reads the checks past the first hundred", async () => {
    const first = Array.from({ length: 100 }, (_, i) => run(`ok ${i}`, "SUCCESS"));
    const rollup = (nodes: unknown[], endCursor: string | null = null) =>
      JSON.stringify({ data: { repository: { found: { rollup: page(nodes, endCursor).data.repository.found } } } });
    const { gh: plain } = fakeGh();
    const gh: Gh = async (args) => {
      if (!args[3]?.includes("items:contexts(")) return plain(args);
      return args.includes("after=next") ? rollup([run("last", "FAILURE")]) : rollup(first, "next");
    };
    const { checks: all } = await readPull(gh, "example/repo", 7);
    expect(all).toHaveLength(101);
    expect(all.at(-1)).toEqual({ name: "last", conclusion: "FAILURE" });
  });

  it("voids a comment that was edited when any of its texts was a record, or cannot be known", async () => {
    const record = reviewHeader("CHANGES_REQUESTED", HEAD, "main", 1).join("\n");
    const long = note("hi", user("owner"), ["hi"]);
    const comments = [
      note(record, user("owner")),
      note(record, user("owner"), ["hi", record]),
      note("never mind", user("owner"), ["never mind", record]),
      note("hi", user("owner"), [null]),
      { ...long, userContentEdits: { pageInfo: { hasNextPage: true }, nodes: [] } },
      { ...long, userContentEdits: null },
      long,
      note("never mind", user("reader"), [record]),
    ];
    const { gh } = fakeGh({ comments, permission: (login) => (login === "owner" ? "admin" : "read") });
    const pull = await readPull(gh, "example/repo", 7);
    expect(pull.comments.map((c) => c.voided)).toEqual([false, true, true, true, true, true, false, true]);
    expect(pull.comments.map((c) => c.trusted)).toEqual([true, true, true, true, true, true, true, false]);
    expect(pull.comments.map((c) => c.texts)).toEqual([
      [],
      ["hi", record],
      ["never mind", record],
      [],
      [],
      [],
      [],
      [record],
    ]);
  });

  const levels: Record<string, string> = { writer: "write", owner: "admin", reader: "read" };
  const permission = (login: string) => levels[login] ?? "none";

  it("trusts a record only from a person who can write, asking once each and never about an app", async () => {
    const body = reviewHeader("PASS", HEAD, "main", 0).join("\n");
    const authors = [user("writer"), user("writer"), user("owner"), user("reader"), bot("owner"), null];
    const comments = authors.map((author) => note(body, author));
    const { gh, asked } = fakeGh({ comments, permission });
    const pull = await readPull(gh, "example/repo", 7);
    expect(pull.comments.map((c) => c.trusted)).toEqual([true, true, true, false, false, false]);
    expect(asked()).toEqual(["writer", "owner", "reader"]);
  });

  it("takes a listed bot's formal review, and never its comment", async () => {
    const reasons = async (replies: Replies) =>
      evaluate(await readPull(fakeGh(replies).gh, "example/repo", 7), { checks: [], bots: ["review-bot"] }).reasons;
    const record = reviewHeader("PASS", HEAD, "release/1", 0).join("\n");
    const missing = "review-bot has not reviewed";
    expect(await reasons({ comments: [note(record, bot("review-bot"))] })).toContain(missing);
    const formal = { state: "COMMENTED", author: bot("review-bot"), commit: { oid: HEAD } };
    expect(await reasons({ reviews: [formal] })).not.toContain(missing);
  });

  it("does not trust an account that is gone, and throws when a permission cannot be read", async () => {
    const comments = [note(reviewHeader("PASS", HEAD, "main", 0).join("\n"), user("gone"))];
    const failing = (message: string) => {
      const fake = fakeGh({ comments });
      const gh: Gh = async (args) => {
        if (args[1]?.includes("collaborators")) throw new GhError(message);
        return fake.gh(args);
      };
      return readPull(gh, "example/repo", 7);
    };
    expect((await failing("gh api exited 1: Not Found (HTTP 404)")).comments.map((c) => c.trusted)).toEqual([false]);
    await expect(failing("HTTP 403")).rejects.toThrow("HTTP 403");
  });

  it("counts people who can write and whose last review that took a side requests changes", async () => {
    const by = (login: string, ...states: string[]) =>
      states.map((state) => ({ state, author: user(login), commit: { oid: HEAD } }));
    const count = async (...reviews: unknown[]) =>
      (await readPull(fakeGh({ reviews, permission }).gh, "example/repo", 7)).changesRequested;
    expect(await count(...by("owner", "APPROVED", "CHANGES_REQUESTED", "COMMENTED"), ...by("writer", "APPROVED"))).toBe(
      1,
    );
    expect(await count(...by("owner", "CHANGES_REQUESTED", "APPROVED"), ...by("writer", "DISMISSED"))).toBe(0);
    expect(await count(...by("reader", "CHANGES_REQUESTED"))).toBe(0);
  });

  it("finds other open pull requests with the same head", async () => {
    const { gh, calls } = fakeGh({ open: "7\n12\n" });
    expect((await readPull(gh, "example/repo", 7)).sameHead).toEqual([12]);
    expect(calls.find((c) => c[2]?.includes("/pulls?"))?.at(-1)).toContain(`"${HEAD}"`);
    await expect(readPull(fakeGh({ open: "<html>" }).gh, "example/repo", 7)).rejects.toThrow("open pull requests");
  });

  it("counts open threads over every page", async () => {
    const { gh, calls } = fakeGh({
      threads: [page([{ isResolved: true }, { isResolved: false }], "next"), page([{ isResolved: false }])],
    });
    expect((await readPull(gh, "example/repo", 7)).unresolvedThreads).toBe(2);
    expect(calls.filter((c) => c.includes("after=next"))).toHaveLength(1);
    const cut = fakeGh({ threads: [page([], null, true)] });
    await expect(readPull(cut.gh, "example/repo", 7)).rejects.toThrow("a page is missing");
  });

  it("throws on a reply it does not understand, naming the field and not its value", async () => {
    const bad = fakeGh({ view: { ...view, headRefOid: "secret" } });
    const error = await readPull(bad.gh, "example/repo", 7).catch((e: Error) => e.message);
    expect(error).toBe("gh pr view: unexpected reply at headRefOid");
    await expect(readPull(fakeGh({ threads: [{ errors: [] }] }).gh, "example/repo", 7)).rejects.toThrow(
      "reviewThreads",
    );
    await expect(readPull(async () => "<html>", "example/repo", 7)).rejects.toThrow("not JSON");
  });
});
