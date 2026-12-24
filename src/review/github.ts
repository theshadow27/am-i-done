import { z } from "zod";

import type { PullState } from "./evaluate.js";
import { parseRecord } from "./record.js";

/**
 * The commit status the gate sets, and the file of the workflow that sets it. Neither is an input to the
 * verdict. The file, not the workflow's name: a project may rename that.
 */
export const STATUS_CONTEXT = "review-status";
export const WORKFLOW_FILE = "review-status.yml";

/** `gh` failed. It gives the HTTP status only in its message, so that is read here and nowhere else. */
export class GhError extends Error {
  readonly httpStatus = Number(/\bHTTP (\d{3})\b/.exec(this.message)?.[1]);
}

/** Runs `gh` with these arguments and returns its stdout. Throws a {@link GhError} when it fails. */
export type Gh = (args: readonly string[]) => Promise<string>;

const check = z
  .discriminatedUnion("__typename", [
    z.object({
      __typename: z.literal("CheckRun"),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      checkSuite: z.object({
        workflowRun: z.object({ workflow: z.object({ resourcePath: z.string() }) }).nullable(),
      }),
    }),
    z.object({ __typename: z.literal("StatusContext"), context: z.string(), state: z.string() }),
  ])
  .transform((c) =>
    c.__typename === "CheckRun"
      ? {
          name: c.name,
          conclusion: (c.status === "COMPLETED" ? c.conclusion : "") ?? "",
          own: c.checkSuite.workflowRun?.workflow.resourcePath.endsWith(`/${WORKFLOW_FILE}`) ?? false,
        }
      : {
          name: c.context,
          conclusion: c.state === "PENDING" || c.state === "EXPECTED" ? "" : c.state,
          own: c.context === STATUS_CONTEXT,
        },
  );

const view = z.object({
  headRefOid: z.string().regex(/^[0-9a-f]{40}$/),
  baseRefName: z.string().min(1),
  headRefName: z.string(),
  /** Null once the fork is deleted. */
  headRepository: z.object({ name: z.string() }).nullable(),
  headRepositoryOwner: z.object({ login: z.string() }).nullable(),
  state: z.string(),
  isDraft: z.boolean(),
  commits: z.array(z.object({ oid: z.string() })),
});

const CHECK =
  "__typename ... on CheckRun{name status conclusion checkSuite{workflowRun{workflow{resourcePath}}}} ... on StatusContext{context state}";

/** `gh pr view` leaves out whether an author is an app, whose name a person may have too, and edits. */
const author = z.object({ __typename: z.string(), login: z.string() }).nullable();
const thread = z.object({ isResolved: z.boolean() });
const comment = z.object({
  body: z.string(),
  createdAt: z.string(),
  lastEditedAt: z.string().nullable(),
  /** Every text it has had, the first included. `diff` is the whole text, or null once someone deleted it. */
  userContentEdits: z
    .object({
      pageInfo: z.object({ hasNextPage: z.boolean() }),
      nodes: z.array(z.object({ diff: z.string().nullable() })),
    })
    .nullable(),
  author,
});
const COMMENT =
  "body createdAt lastEditedAt author{__typename login} userContentEdits(first:100){pageInfo{hasNextPage} nodes{diff}}";
const review = z.object({ state: z.string(), author, commit: z.object({ oid: z.string() }).nullable() });

/** Everything the verdict needs. Throws when any of it cannot be read: unread is never a pass. */
export async function readPull(gh: Gh, repo: string, pr: number): Promise<PullState> {
  const fields = Object.keys(view.shape).join(",");
  const onPull = (items: string) => `found:pullRequest(number:${pr}){${items}}`;
  const [pull, threads, comments, reviews] = await Promise.all([
    gh(["pr", "view", String(pr), "--repo", repo, "--json", fields]).then((text) => parse("gh pr view", view, text)),
    connection(gh, repo, onPull, "reviewThreads", "isResolved", thread),
    connection(gh, repo, onPull, "comments", COMMENT, comment),
    connection(gh, repo, onPull, "reviews", "state author{__typename login} commit{oid}", review),
  ]);
  const onHead = (items: string) =>
    `found:object(oid:"${pull.headRefOid}"){... on Commit{rollup:statusCheckRollup{${items}}}}`;
  const [compare, sameHead, checks, headPushedAt] = await Promise.all([
    // refs/heads: a tag may have the branch's name.
    gh(["api", `repos/${repo}/compare/${encodeURIComponent(`refs/heads/${pull.baseRefName}`)}...${pull.headRefOid}`]),
    othersWithHead(gh, repo, pr, pull.headRefOid),
    connection(gh, repo, onHead, "contexts", CHECK, check),
    pushedAt(gh, pull),
  ]);
  const requesters = requestingChanges(reviews);
  const records = comments.filter(isRecord);
  const writers = await canWrite(gh, repo, new Set([...records.flatMap((c) => person(c.author)), ...requesters]));
  return {
    headSha: pull.headRefOid,
    base: pull.baseRefName,
    open: pull.state === "OPEN",
    draft: pull.isDraft,
    comments: comments.map((c) => {
      const voided = c.lastEditedAt !== null && isRecord(c);
      return {
        body: c.body,
        author: c.author?.login ?? "",
        trusted: person(c.author).some((login) => writers.has(login)),
        voided,
        texts: voided ? (allTexts(c) ?? []) : [],
        at: c.lastEditedAt ?? c.createdAt,
      };
    }),
    // All of them. When a workflow's job is rerun, GitHub's rollup leaves out the attempt it replaced and keeps
    // other jobs of the same name, so two entries are two jobs and neither says anything about the other. Of an
    // app's checks it keeps the newest of each name, as for a required check: the app has corrected itself.
    checks: checks.filter((c) => !c.own).map(({ name, conclusion }) => ({ name, conclusion })),
    headPushedAt,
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

/** Every text an edited comment has had, or `undefined` when GitHub does not have them all. */
function allTexts({ userContentEdits: edits }: z.infer<typeof comment>): string[] | undefined {
  const texts = edits?.nodes.flatMap(({ diff }) => diff ?? []);
  return edits?.pageInfo.hasNextPage === false && texts?.length === edits.nodes.length ? texts : undefined;
}

/** Whether a comment gives a verdict, or an earlier text of it did, or cannot be known not to have. */
function isRecord(c: z.infer<typeof comment>): boolean {
  if (parseRecord(c.body) !== undefined) return true;
  return c.lastEditedAt !== null && (allTexts(c)?.some((text) => parseRecord(text) !== undefined) ?? true);
}

/**
 * When the head was first pushed to its branch. A commit's own dates are the clock of whoever made it; GitHub's log of
 * the branch is GitHub's. `undefined` when that log does not say: another token than ours may not read it.
 */
async function pushedAt(gh: Gh, pull: z.infer<typeof view>): Promise<string | undefined> {
  if (pull.headRepository === null || pull.headRepositoryOwner === null) return undefined;
  const repo = `${pull.headRepositoryOwner.login}/${pull.headRepository.name}`;
  const ref = encodeURIComponent(`refs/heads/${pull.headRefName}`);
  const text = await gh([
    ...["api", "--paginate", `repos/${repo}/activity?ref=${ref}&per_page=100`],
    ...["--jq", `.[] | select(.after == "${pull.headRefOid}") | "\\(.timestamp) \\(.activity_type)"`],
  ]).catch((error: unknown) => {
    if (error instanceof GhError && [403, 404].includes(error.httpStatus)) return "";
    throw error;
  });
  const [time = "", type] = text.split("\n").filter(Boolean).sort()[0]?.split(" ") ?? [];
  // A branch starts at its first push, before its pull request and any comment there. Later than one, it was renamed.
  return type === "branch_creation" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(time) ? undefined : time;
}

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
 * Which of these people can write to the repository. GitHub's `authorAssociation` does not say: an
 * organization's member, or a collaborator, may only be able to read.
 */
async function canWrite(gh: Gh, repo: string, logins: ReadonlySet<string>): Promise<Set<string>> {
  const shape = z.object({ permission: z.string() });
  const found = await Promise.all(
    [...logins].map(async (login) => {
      const text = await gh(["api", `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`]).catch(
        (error: unknown) => {
          if (error instanceof GhError && error.httpStatus === 404) return '{"permission":"none"}'; // the account is gone
          throw error;
        },
      );
      const { permission } = parse("collaborator permission", shape, text);
      return permission === "admin" || permission === "write" ? [login] : [];
    }),
  );
  return new Set(found.flat());
}

/** Every node of a list, over all its pages: the pull request's own, or the checks of a commit, which may have none. */
async function connection<T extends z.ZodType>(
  gh: Gh,
  repo: string,
  from: (items: string) => string,
  field: string,
  selection: string,
  node: T,
): Promise<z.output<T>[]> {
  const list = z.object({
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
    nodes: z.array(node),
  });
  const shape = z.object({
    data: z.object({
      repository: z.object({
        found: z.union([
          z.object({ items: list }),
          z.object({ rollup: z.object({ items: list }).nullable() }).transform(({ rollup }) => ({
            items: rollup?.items ?? { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          })),
        ]),
      }),
    }),
  });
  const items = `items:${field}(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{${selection}}}`;
  const query = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){${from(items)}}}`;
  const [owner, name] = repo.split("/");
  const all: z.output<T>[] = [];
  let after: string | null = null;
  do {
    const page: string[] = after === null ? [] : ["-f", `after=${after}`];
    const text = await gh([
      ...["api", "graphql", "-f", `query=${query}`],
      ...["-f", `owner=${owner}`, "-f", `name=${name}`, ...page],
    ]);
    const { nodes, pageInfo } = parse(field, shape, text).data.repository.found.items;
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
