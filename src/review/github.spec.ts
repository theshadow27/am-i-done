import { describe, expect, it } from "bun:test";

import { type Gh, readPull, STATUS_CONTEXT, WORKFLOW } from "./github.js";
import { reviewHeader } from "./record.js";

const HEAD = "2".repeat(40);
const run = (name: string, conclusion: string, workflowName = "ci") => ({
  __typename: "CheckRun",
  name,
  conclusion,
  workflowName,
});
const view = {
  headRefOid: HEAD,
  baseRefName: "release/1",
  state: "OPEN",
  isDraft: false,
  comments: [{ body: "hi", author: { login: "someone" }, createdAt: "2026-01-01T00:00:00Z" }],
  statusCheckRollup: [
    run("gate", "SUCCESS"),
    run("evaluate", "", WORKFLOW),
    { __typename: "StatusContext", context: STATUS_CONTEXT, state: "PENDING" },
    { __typename: "StatusContext", context: "deploy", state: "PENDING" },
    { __typename: "StatusContext", context: "scan", state: "SUCCESS" },
  ],
  commits: [{ oid: HEAD }],
  reviews: [
    { author: { login: "bot" }, commit: { oid: HEAD } },
    { author: null, commit: null },
  ],
};
const threadPage = (resolved: boolean[], endCursor: string | null = null) => ({
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          pageInfo: { hasNextPage: endCursor !== null, endCursor },
          nodes: resolved.map((isResolved) => ({ isResolved })),
        },
      },
    },
  },
});

function fakeGh(replies: { view?: unknown; threads?: unknown[]; compare?: unknown } = {}) {
  const calls: string[][] = [];
  const pages = [...(replies.threads ?? [threadPage([])])];
  const gh: Gh = async (args) => {
    calls.push([...args]);
    if (args[0] === "pr") return JSON.stringify(replies.view ?? view);
    if (args[1] === "graphql") return JSON.stringify(pages.shift());
    return JSON.stringify(replies.compare ?? { behind_by: 0 });
  };
  return { gh, calls };
}

describe("readPull", () => {
  it("reads the pull request, leaving out the gate's own status and jobs", async () => {
    const { gh, calls } = fakeGh({ compare: { behind_by: 4 } });
    expect(await readPull(gh, "example/repo", 7)).toEqual({
      headSha: HEAD,
      base: "release/1",
      open: true,
      draft: false,
      comments: [{ body: "hi", trusted: false, createdAt: "2026-01-01T00:00:00Z" }],
      checks: [
        { name: "gate", conclusion: "SUCCESS" },
        { name: "deploy", conclusion: "" },
        { name: "scan", conclusion: "SUCCESS" },
      ],
      commits: [HEAD],
      reviews: [
        { login: "bot", sha: HEAD },
        { login: "", sha: "" },
      ],
      unresolvedThreads: 0,
      behindBy: 4,
    });
    expect(calls.at(-1)).toEqual(["api", `repos/example/repo/compare/release%2F1...${HEAD}`]);
  });

  it("reads a commit with no checks yet", async () => {
    const { gh } = fakeGh({ view: { ...view, statusCheckRollup: null } });
    expect((await readPull(gh, "example/repo", 7)).checks).toEqual([]);
  });

  it("keeps the newest run of each check, and one still running over any that finished", async () => {
    const at = (name: string, conclusion: string, completedAt?: string, workflow = "ci") => ({
      ...run(name, conclusion, workflow),
      ...(completedAt === undefined ? {} : { completedAt }),
    });
    const statusCheckRollup = [
      at("gate", "FAILURE", "2026-01-01T00:00:00Z"),
      at("gate", "SUCCESS", "2026-01-02T00:00:00Z"),
      at("gate", "FAILURE", "2026-01-01T12:00:00Z"),
      at("gate", "FAILURE", "2026-01-01T00:00:00Z", "other"),
      at("scan", ""),
      at("scan", "SUCCESS", "2026-01-02T00:00:00Z"),
      at("lint", "SUCCESS", "2026-01-02T00:00:00Z"),
      at("lint", ""),
    ];
    const { gh } = fakeGh({ view: { ...view, statusCheckRollup } });
    expect((await readPull(gh, "example/repo", 7)).checks).toEqual([
      { name: "gate", conclusion: "SUCCESS" },
      { name: "gate", conclusion: "FAILURE" },
      { name: "scan", conclusion: "" },
      { name: "lint", conclusion: "" },
    ]);
  });

  it("trusts a record only from someone who can write, asking once each", async () => {
    const body = reviewHeader("PASS", HEAD, "main", 0).join("\n");
    const people = ["writer", "writer", "owner", "reader", "app"].map((login) => ({ login }));
    const comments = [...people, null].map((author) => ({ body, author, createdAt: "2026-01-01T00:00:00Z" }));
    const { gh: plain } = fakeGh({ view: { ...view, comments } });
    const asked: string[] = [];
    const permissions: Record<string, string> = { writer: "write", owner: "admin", reader: "read" };
    const gh: Gh = async (args) => {
      const login = /collaborators\/(.*)\/permission/.exec(args[1] ?? "")?.[1];
      if (login === undefined) return plain(args);
      asked.push(login);
      if (login === "app") throw new Error("gh api exited 1: Not Found (HTTP 404)");
      return JSON.stringify({ permission: permissions[login] });
    };
    const pull = await readPull(gh, "example/repo", 7);
    expect(pull.comments.map((c) => c.trusted)).toEqual([true, true, true, false, false, false]);
    expect(asked).toEqual(["writer", "owner", "reader", "app"]);
    const { gh: again } = fakeGh({ view: { ...view, comments } });
    const failing: Gh = async (args) => {
      if (args[1]?.includes("collaborators")) throw new Error("HTTP 500");
      return again(args);
    };
    await expect(readPull(failing, "example/repo", 7)).rejects.toThrow("HTTP 500");
  });

  it("counts open threads over every page", async () => {
    const { gh, calls } = fakeGh({ threads: [threadPage([true, false], "next"), threadPage([false])] });
    expect((await readPull(gh, "example/repo", 7)).unresolvedThreads).toBe(2);
    expect(calls.filter((c) => c[1] === "graphql")[1]).toContain("after=next");
  });

  it("throws on a reply it does not understand, naming the field and not its value", async () => {
    const bad = fakeGh({ view: { ...view, headRefOid: "secret" } });
    const error = await readPull(bad.gh, "example/repo", 7).catch((e: Error) => e.message);
    expect(error).toBe("gh pr view: unexpected reply at headRefOid");
    await expect(readPull(fakeGh({ threads: [{ errors: [] }] }).gh, "example/repo", 7)).rejects.toThrow(
      "review threads",
    );
    await expect(readPull(async () => "<html>", "example/repo", 7)).rejects.toThrow("not JSON");
  });
});
