import { z } from "zod";

import type { PullState } from "./evaluate.js";
import { parseRecord } from "./record.js";

/** The commit status the gate sets, and the workflow that sets it. Neither is an input to the verdict. */
export const STATUS_CONTEXT = "review-status";
export const WORKFLOW = "Review status";

/** Runs `gh` with these arguments and returns its stdout. Throws when it fails. */
export type Gh = (args: readonly string[]) => Promise<string>;

const check = z
  .discriminatedUnion("__typename", [
    z.object({
      __typename: z.literal("CheckRun"),
      name: z.string(),
      status: z.string(),
      conclusion: z.string(),
      workflowName: z.string().optional(),
      startedAt: z.string(),
    }),
    z.object({ __typename: z.literal("StatusContext"), context: z.string(), state: z.string() }),
  ])
  .transform((c) =>
    c.__typename === "CheckRun"
      ? {
          name: c.name,
          conclusion: c.status === "COMPLETED" ? c.conclusion : "",
          own: c.workflowName === WORKFLOW,
          workflow: c.workflowName ?? "",
          at: c.startedAt,
        }
      : {
          name: c.context,
          conclusion: c.state === "PENDING" || c.state === "EXPECTED" ? "" : c.state,
          own: c.context === STATUS_CONTEXT,
          workflow: "",
          at: "",
        },
  );

const view = z.object({
  headRefOid: z.string().regex(/^[0-9a-f]{40}$/),
  baseRefName: z.string().min(1),
  state: z.string(),
  isDraft: z.boolean(),
  statusCheckRollup: z.array(check).nullable(),
  commits: z.array(z.object({ oid: z.string() })),
});

/** `gh pr view` leaves out whether an author is an app, whose name a person may have too, and edits. */
const author = z.object({ __typename: z.string(), login: z.string() }).nullable();
const thread = z.object({ isResolved: z.boolean() });
const comment = z.object({ body: z.string(), createdAt: z.string(), lastEditedAt: z.string().nullable(), author });
const review = z.object({ state: z.string(), author, commit: z.object({ oid: z.string() }).nullable() });

/** Everything the verdict needs. Throws when any of it cannot be read: unread is never a pass. */
export async function readPull(gh: Gh, repo: string, pr: number): Promise<PullState> {
  const fields = Object.keys(view.shape).join(",");
  const [pull, threads, comments, reviews] = await Promise.all([
    gh(["pr", "view", String(pr), "--repo", repo, "--json", fields]).then((text) => parse("gh pr view", view, text)),
    connection(gh, repo, pr, "reviewThreads", "isResolved", thread),
    connection(gh, repo, pr, "comments", "body createdAt lastEditedAt author{__typename login}", comment),
    connection(gh, repo, pr, "reviews", "state author{__typename login} commit{oid}", review),
  ]);
  const [compare, sameHead] = await Promise.all([
    // refs/heads: a tag may have the branch's name.
    gh(["api", `repos/${repo}/compare/${encodeURIComponent(`refs/heads/${pull.baseRefName}`)}...${pull.headRefOid}`]),
    othersWithHead(gh, repo, pr, pull.headRefOid),
  ]);
  const requesters = requestingChanges(reviews);
  const records = comments.filter((c) => parseRecord(c.body) !== undefined);
  const writers = await canWrite(gh, repo, new Set([...records.flatMap((c) => person(c.author)), ...requesters]));
  return {
    headSha: pull.headRefOid,
    base: pull.baseRefName,
    open: pull.state === "OPEN",
    draft: pull.isDraft,
    comments: comments.map((c) => ({
      body: c.body,
      trusted: person(c.author).some((login) => writers.has(login)),
      edited: c.lastEditedAt !== null,
      createdAt: c.createdAt,
    })),
    checks: latest((pull.statusCheckRollup ?? []).filter((c) => !c.own)).map(({ name, conclusion }) => ({
      name,
      conclusion,
    })),
    commits: pull.commits.map((c) => c.oid),
    reviews: reviews.flatMap((r) =>
      r.author?.__typename === "Bot" && r.state !== "DISMISSED"
        ? [{ login: r.author.login, sha: r.commit?.oid ?? "" }]
        : [],
    ),
    changesRequested: requesters.filter((login) => writers.has(login)).length,
    sameHead,
    unresolvedThreads: threads.filter((t) => !t.isResolved).length,
    behindBy: parse("gh api compare", z.object({ behind_by: z.number() }), compare).behind_by,
  };
}

const person = (who: z.infer<typeof author>) => (who?.__typename === "User" ? [who.login] : []);

/** People whose last review that took a side requests changes. A later plain comment does not withdraw it. */
function requestingChanges(reviews: readonly z.infer<typeof review>[]): string[] {
  const stands = new Map<string, string>();
  for (const r of reviews)
    for (const login of person(r.author))
      if (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) stands.set(login, r.state);
  return [...stands].flatMap(([login, state]) => (state === "CHANGES_REQUESTED" ? [login] : []));
}

async function othersWithHead(gh: Gh, repo: string, pr: number, sha: string): Promise<number[]> {
  const text = await gh([
    ...["api", "--paginate", `repos/${repo}/pulls?state=open&per_page=100`],
    ...["--jq", `.[] | select(.head.sha == "${sha}") | .number`],
  ]);
  const numbers = text.split("\n").filter((line) => line !== "");
  if (numbers.some((n) => !/^\d+$/.test(n))) throw new Error("open pull requests: unexpected reply");
  return numbers.map(Number).filter((n) => n !== pr);
}

/**
 * The newest run of each check: a commit keeps the failed run that a later one replaced. By
 * start, not finish: an old run may finish last. One still running is newer than any that finished.
 */
function latest<T extends { name: string; workflow: string; conclusion: string; at: string }>(checks: T[]): T[] {
  const newest = new Map<string, T>();
  for (const c of checks) {
    const key = JSON.stringify([c.workflow, c.name]);
    const seen = newest.get(key);
    if (seen === undefined || (seen.conclusion !== "" && (c.conclusion === "" || c.at > seen.at))) newest.set(key, c);
  }
  return [...newest.values()];
}

/**
 * Which of these people can write to the repository. GitHub's `authorAssociation` does not say: an
 * organization's member, or a collaborator, may only be able to read.
 */
async function canWrite(gh: Gh, repo: string, logins: ReadonlySet<string>): Promise<Set<string>> {
  const shape = z.object({ permission: z.string() });
  const found = await Promise.all(
    [...logins].map(async (login) => {
      const text = await gh(["api", `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`]).catch(
        (error: Error) => {
          if (error.message.includes("HTTP 404")) return '{"permission":"none"}'; // the account is gone
          throw error;
        },
      );
      const { permission } = parse("collaborator permission", shape, text);
      return permission === "admin" || permission === "write" ? [login] : [];
    }),
  );
  return new Set(found.flat());
}

/** Every node of one of the pull request's lists, over all its pages. */
async function connection<T extends z.ZodType>(
  gh: Gh,
  repo: string,
  pr: number,
  field: string,
  selection: string,
  node: T,
): Promise<z.output<T>[]> {
  const list = z.object({
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
    nodes: z.array(node),
  });
  const shape = z.object({
    data: z.object({ repository: z.object({ pullRequest: z.object({ items: list }) }) }),
  });
  const query = `query($owner:String!,$name:String!,$pr:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){items:${field}(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{${selection}}}}}}`;
  const [owner, name] = repo.split("/");
  const all: z.output<T>[] = [];
  let after: string | null = null;
  do {
    const page: string[] = after === null ? [] : ["-f", `after=${after}`];
    const text = await gh([
      ...["api", "graphql", "-f", `query=${query}`],
      ...["-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `pr=${pr}`, ...page],
    ]);
    const { nodes, pageInfo } = parse(field, shape, text).data.repository.pullRequest.items;
    all.push(...nodes);
    if (pageInfo.hasNextPage && pageInfo.endCursor === null) throw new Error(`${field}: a page is missing`);
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after !== null);
  return all;
}

/** Names the fields that did not fit, never their values: this ends up in a public log. */
function parse<T extends z.ZodType>(what: string, shape: T, text: string): z.output<T> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`${what}: the reply is not JSON`, { cause: error });
  }
  const parsed = shape.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new Error(`${what}: unexpected reply at ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
}
