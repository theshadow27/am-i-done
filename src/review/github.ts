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
      conclusion: z.string(),
      workflowName: z.string().optional(),
      completedAt: z.string().optional(),
    }),
    z.object({ __typename: z.literal("StatusContext"), context: z.string(), state: z.string() }),
  ])
  .transform((c) =>
    c.__typename === "CheckRun"
      ? {
          name: c.name,
          conclusion: c.conclusion,
          own: c.workflowName === WORKFLOW,
          workflow: c.workflowName ?? "",
          at: c.completedAt ?? "",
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
  comments: z.array(
    z.object({ body: z.string(), author: z.object({ login: z.string() }).nullable(), createdAt: z.string() }),
  ),
  statusCheckRollup: z.array(check).nullable(),
  commits: z.array(z.object({ oid: z.string() })),
  reviews: z.array(
    z.object({ author: z.object({ login: z.string() }).nullable(), commit: z.object({ oid: z.string() }).nullable() }),
  ),
});

const threads = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        reviewThreads: z.object({
          pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          nodes: z.array(z.object({ isResolved: z.boolean() })),
        }),
      }),
    }),
  }),
});

const THREADS =
  "query($owner:String!,$name:String!,$pr:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{isResolved}}}}}";

/** Everything the verdict needs. Throws when any of it cannot be read: unread is never a pass. */
export async function readPull(gh: Gh, repo: string, pr: number): Promise<PullState> {
  const fields = Object.keys(view.shape).join(",");
  const [pull, unresolvedThreads] = await Promise.all([
    gh(["pr", "view", String(pr), "--repo", repo, "--json", fields]).then((text) => parse("gh pr view", view, text)),
    unresolved(gh, repo, pr),
  ]);
  const compare = await gh([
    "api",
    `repos/${repo}/compare/${encodeURIComponent(pull.baseRefName)}...${pull.headRefOid}`,
  ]);
  const records = pull.comments.filter((c) => parseRecord(c.body) !== undefined);
  const writers = await canWrite(gh, repo, new Set(records.flatMap((c) => c.author?.login || [])));
  return {
    headSha: pull.headRefOid,
    base: pull.baseRefName,
    open: pull.state === "OPEN",
    draft: pull.isDraft,
    comments: pull.comments.map((c) => ({
      body: c.body,
      trusted: writers.has(c.author?.login ?? ""),
      createdAt: c.createdAt,
    })),
    checks: latest((pull.statusCheckRollup ?? []).filter((c) => !c.own)).map(({ name, conclusion }) => ({
      name,
      conclusion,
    })),
    commits: pull.commits.map((c) => c.oid),
    reviews: pull.reviews.map((r) => ({ login: r.author?.login ?? "", sha: r.commit?.oid ?? "" })),
    unresolvedThreads,
    behindBy: parse("gh api compare", z.object({ behind_by: z.number() }), compare).behind_by,
  };
}

/**
 * The newest run of each check: a commit keeps the failed run that a later one replaced. One still
 * running is newer than any that finished.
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
          if (error.message.includes("HTTP 404")) return '{"permission":"none"}'; // an app, not a person
          throw error;
        },
      );
      const { permission } = parse("collaborator permission", shape, text);
      return permission === "admin" || permission === "write" ? [login] : [];
    }),
  );
  return new Set(found.flat());
}

async function unresolved(gh: Gh, repo: string, pr: number): Promise<number> {
  const [owner, name] = repo.split("/");
  let count = 0;
  let after: string | null = null;
  do {
    const page: string[] = after === null ? [] : ["-f", `after=${after}`];
    const text = await gh([
      ...["api", "graphql", "-f", `query=${THREADS}`],
      ...["-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `pr=${pr}`, ...page],
    ]);
    const { nodes, pageInfo } = parse("review threads", threads, text).data.repository.pullRequest.reviewThreads;
    count += nodes.filter((n) => !n.isResolved).length;
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after !== null);
  return count;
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
