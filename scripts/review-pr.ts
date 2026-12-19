#!/usr/bin/env bun
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { spawnCaptured } from "../src/spawn.js";
import { tmpFile } from "../src/tmp.js";

/**
 * Unshared-priors review of a GitHub pull request.
 *
 * Each reviewer is a local coding-agent CLI, run independently and in parallel. A reviewer sees the
 * PR title, body, diff, the repo's CLAUDE.md, and a standing checklist — never the author's session
 * and never another reviewer's output. Overall PASS requires every reviewer to return PASS with no
 * material issues.
 */

export const USAGE = `Usage: bun run review-pr <pr-number> [options]

Runs an unshared-priors review of a GitHub pull request with independent local coding-agent CLIs.

  --post                 Post the formatted review to the PR with gh pr comment
  --repo <owner/name>    GitHub repository (default: the current checkout's remote)
  --reviewers <list>     Comma-separated reviewers (default: claude,codex)
  -h, --help             Show this help`;

export const REVIEWERS = ["claude", "codex"] as const;
export type ReviewerId = (typeof REVIEWERS)[number];

export const DISPOSITIONS = ["PASS", "CHANGES_REQUESTED"] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

export const GH_TIMEOUT_MS = 60_000;
export const REVIEWER_TIMEOUT_MS = 300_000;

export const STANDING_CHECKLIST = `Standing completeness and correctness checklist:
- Does the change do what the title and description claim, including edge cases the description names?
- Are there correctness bugs, missed branches, broken invariants, or incomplete work relative to the stated goal?
- Are tests present, and do they actually exercise the change rather than restating existing behaviour?
- Does the change follow the repository checklist in CLAUDE.md when one is provided?
- Are there security, data-loss, compatibility, or operational risks?
- Is anything required by the stated goal missing, silently skipped, or left for later without saying so?`;

export interface CommandResult {
  code: number | null;
  /** stdout only: reviewer verdicts are parsed from this, never from stderr. */
  output: string;
  aborted: boolean;
  error?: string;
  stderr?: string;
}

export interface RunOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
  stdin?: string;
}

export type RunCommand = (argv: readonly string[], options: RunOptions) => Promise<CommandResult>;

export interface ReviewIo {
  cwd: string;
  env: Record<string, string | undefined>;
  log: (text: string) => void;
  error: (text: string) => void;
  run: RunCommand;
  readFile: (path: string) => string | undefined;
}

export interface ParsedArgs {
  help: boolean;
  post: boolean;
  pr: number;
  repo?: string;
  reviewers: ReviewerId[];
}

export interface LinkedIssue {
  number: number;
  title?: string;
  url?: string;
}

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  url: string;
  headRefOid: string;
  issues: LinkedIssue[];
  diff: string;
  checklist?: string;
}

export interface ReviewerReport {
  id: ReviewerId;
  verdict: Disposition;
  material: string[];
  nits: string[];
  failure?: string;
  raw: string;
}

export interface ReviewResult {
  disposition: Disposition;
  headSha: string;
  pullRequest: PullRequest;
  reviewers: ReviewerReport[];
}

const OPTIONS = {
  post: { type: "boolean" },
  repo: { type: "string" },
  reviewers: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

const ISSUE_REF = /(?:^|[^\w/#])#(\d+)\b/g;

/** Parse CLI arguments. Throws on usage errors so the caller can print them and exit 2. */
export function parseReviewArgs(argv: string[]): ParsedArgs {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: OPTIONS,
  });
  if (values.help) return { help: true, post: false, pr: 0, reviewers: [...REVIEWERS] };
  if (positionals.length !== 1) throw new Error("expected exactly one pull request number");
  const raw = positionals[0] ?? "";
  if (!/^[1-9]\d*$/.test(raw))
    throw new Error(`pull request number must be a positive integer, got ${JSON.stringify(raw)}`);
  const reviewers = parseReviewers(values.reviewers);
  const parsed: ParsedArgs = {
    help: false,
    post: values.post === true,
    pr: Number(raw),
    reviewers,
  };
  if (values.repo !== undefined) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(values.repo))
      throw new Error(`--repo must be owner/name, got ${JSON.stringify(values.repo)}`);
    parsed.repo = values.repo;
  }
  return parsed;
}

export function parseReviewers(value: string | undefined): ReviewerId[] {
  const names = (value ?? REVIEWERS.join(","))
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length === 0) throw new Error("need at least one reviewer");
  const seen = new Set<ReviewerId>();
  const reviewers: ReviewerId[] = [];
  for (const name of names) {
    if (!isReviewer(name))
      throw new Error(`unknown reviewer ${JSON.stringify(name)}; expected ${REVIEWERS.join(", ")}`);
    if (seen.has(name)) continue;
    seen.add(name);
    reviewers.push(name);
  }
  return reviewers;
}

const isReviewer = (name: string): name is ReviewerId => (REVIEWERS as readonly string[]).includes(name);

export function repoArgs(repo: string | undefined): string[] {
  return repo === undefined ? [] : ["--repo", repo];
}

/** Issue numbers mentioned as `#12` in the title or body, plus GitHub's closing-issue links. */
export function linkedIssues(title: string, body: string, closing: unknown): LinkedIssue[] {
  const byNumber = new Map<number, LinkedIssue>();
  if (Array.isArray(closing)) {
    for (const entry of closing) {
      if (entry === null || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      const number = record["number"];
      if (typeof number !== "number" || !Number.isInteger(number) || number <= 0) continue;
      const issue: LinkedIssue = { number };
      if (typeof record["title"] === "string") issue.title = record["title"];
      if (typeof record["url"] === "string") issue.url = record["url"];
      byNumber.set(number, issue);
    }
  }
  for (const text of [title, body]) {
    for (const match of text.matchAll(ISSUE_REF)) {
      const number = Number(match[1]);
      if (!byNumber.has(number)) byNumber.set(number, { number });
    }
  }
  return [...byNumber.values()].sort((a, b) => a.number - b.number);
}

export function assemblePrompt(pr: PullRequest): string {
  const issues =
    pr.issues.length === 0
      ? "(none referenced)"
      : pr.issues
          .map((issue) => {
            const title = issue.title === undefined ? "" : ` ${issue.title}`;
            const url = issue.url === undefined ? "" : ` ${issue.url}`;
            return `- #${issue.number}${title}${url}`;
          })
          .join("\n");
  const checklist =
    pr.checklist === undefined || pr.checklist.trim() === ""
      ? "No CLAUDE.md was present in the repository. Use the standing checklist alone."
      : pr.checklist.trimEnd();
  return `You are an independent pull-request reviewer. This is an unshared-priors review: you have no access to the author's session history, other reviewers, or prior review comments. Judge only the materials in this brief.

Public repository: this review may be posted on a public GitHub pull request. Keep every comment strictly generic. Never mention any specific consumer repository, private project, organisation, customer, or internal system. Use placeholders such as @example/*, example.com, or "someone".

Blocking rule: request changes only for material problems — correctness bugs, incomplete work relative to the stated goal, broken or missing tests for the change, security or data-loss risk, or a violation of the repository checklist. Nits (style, naming, optional polish) are non-blocking. List nits separately. Nits must not cause CHANGES_REQUESTED. Use your best judgment for nits.

Thoroughness: audit the entire diff thoroughly and report all material issues in a single pass. Do not stop after finding the first problem. Keep reading every hunk, including later files, and list every blocking issue you find.

# Pull request
Number: ${pr.number}
Title: ${pr.title}
URL: ${pr.url}
Head SHA: ${pr.headRefOid}

## Linked issues
${issues}

## Description
${pr.body.trim() === "" ? "(empty)" : pr.body}

## Diff
${pr.diff.trim() === "" ? "(empty diff)" : pr.diff}

# Repository checklist (CLAUDE.md)
${checklist}

# ${STANDING_CHECKLIST}

# Output
Reply with a single JSON object and nothing else:
{
  "verdict": "PASS" | "CHANGES_REQUESTED",
  "material": ["blocking issue", "..."],
  "nits": ["non-blocking note", "..."]
}

Return PASS only when there are zero material issues. Use empty arrays when there is nothing to list.
`;
}

export function reviewerArgv(id: ReviewerId, lastMessagePath?: string): string[] {
  switch (id) {
    case "claude":
      // No --bare: that mode ignores claude.ai OAuth and subscription logins.
      // --no-session-persistence keeps this run from becoming another reviewer's prior.
      // The brief, including CLAUDE.md, is on stdin.
      return [
        "claude",
        "--model",
        "sonnet",
        "-p",
        "Follow the review brief on stdin. Reply with the required JSON object only.",
        "--no-session-persistence",
        "--output-format",
        "text",
        "--permission-mode",
        "plan",
      ];
    case "codex": {
      // `-` reads the brief from stdin. --output-last-message keeps the verdict out of the
      // progress trace Codex writes to stderr, which repeats the prompt and the diff.
      if (lastMessagePath === undefined) throw new Error("codex review needs a last-message path");
      return [
        "codex",
        "exec",
        "--ephemeral",
        "--sandbox",
        "read-only",
        "--skip-git-repo-check",
        "--output-last-message",
        lastMessagePath,
        "-",
      ];
    }
  }
}

/** Pull a verdict out of a reviewer's final message. Unparseable output is a failure, not a PASS. */
export function parseReviewerOutput(id: ReviewerId, raw: string): ReviewerReport {
  const json = extractJsonObject(raw);
  if (json !== undefined) {
    const parsed = reportFromJson(id, json, raw);
    if (parsed !== undefined) return parsed;
  }
  const text = reportFromText(id, raw);
  if (text !== undefined) return text;
  return unparseable(id, raw);
}

function unparseable(id: ReviewerId, raw: string): ReviewerReport {
  return {
    id,
    verdict: "CHANGES_REQUESTED",
    material: ["reviewer output did not contain a clear PASS or CHANGES_REQUESTED verdict"],
    nits: [],
    failure: "unparseable reviewer output",
    raw,
  };
}

function reportFromJson(id: ReviewerId, value: unknown, raw: string): ReviewerReport | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const verdict = normalizeVerdict(record["verdict"]);
  if (verdict === undefined) return undefined;
  const material = stringList(record["material"] ?? record["materialIssues"] ?? record["material_issues"]);
  const nits = stringList(record["nits"] ?? record["notes"] ?? record["nonBlocking"]);
  return finalizeReport(id, verdict, material, nits, raw);
}

function reportFromText(id: ReviewerId, raw: string): ReviewerReport | undefined {
  // Only an anchored VERDICT/DISPOSITION line counts. A loose PASS token in prose is not a verdict.
  const verdictMatch = /(?:^|\n)\s*(?:VERDICT|DISPOSITION)\s*[:-]\s*(PASS|CHANGES_REQUESTED)\s*(?:\n|$)/i.exec(raw);
  if (verdictMatch === null) return undefined;
  const verdict = normalizeVerdict(verdictMatch[1]);
  if (verdict === undefined) return undefined;
  const material = sectionItems(raw, /material(?:\s+issues)?/i);
  const nits = sectionItems(raw, /(?:non-blocking\s+)?(?:nits|notes)/i);
  return finalizeReport(id, verdict, material, nits, raw);
}

function finalizeReport(
  id: ReviewerId,
  verdict: Disposition,
  material: string[],
  nits: string[],
  raw: string,
): ReviewerReport {
  // A PASS with blocking findings is not a pass: material issues decide the verdict.
  const blocked = material.length > 0;
  return {
    id,
    verdict: blocked ? "CHANGES_REQUESTED" : verdict,
    material,
    nits,
    raw,
  };
}

function normalizeVerdict(value: unknown): Disposition | undefined {
  if (typeof value !== "string") return undefined;
  const upper = value.trim().toUpperCase().replaceAll(" ", "_");
  if (upper === "PASS") return "PASS";
  if (upper === "CHANGES_REQUESTED" || upper === "CHANGESREQUESTED") return "CHANGES_REQUESTED";
  return undefined;
}

function stringList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") return value.trim() === "" || isNone(value) ? [] : [value.trim()];
  if (!Array.isArray(value)) return [formatIssue(value)];
  return value.map(formatIssue).filter((item) => item.length > 0 && !isNone(item));
}

function formatIssue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const title = typeof record["title"] === "string" ? record["title"].trim() : "";
    const detail =
      typeof record["detail"] === "string"
        ? record["detail"].trim()
        : typeof record["body"] === "string"
          ? record["body"].trim()
          : typeof record["message"] === "string"
            ? record["message"].trim()
            : "";
    if (title !== "" && detail !== "") return `${title}: ${detail}`;
    if (title !== "") return title;
    if (detail !== "") return detail;
  }
  return JSON.stringify(value);
}

const isNone = (text: string): boolean => /^(none|n\/a|nothing|-)$/i.test(text.trim());

function sectionItems(raw: string, heading: RegExp): string[] {
  const lines = raw.split(/\r?\n/);
  const items: string[] = [];
  let inSection = false;
  for (const line of lines) {
    const header = /^(?:#{1,6}\s+)?([A-Za-z][A-Za-z0-9 /_-]*?)\s*:?\s*$/.exec(line.trim());
    if (header !== null && heading.test(header[1] ?? "")) {
      inSection = true;
      continue;
    }
    if (inSection && header !== null && /verdict|disposition|material|nits|notes|summary/i.test(header[1] ?? "")) {
      break;
    }
    if (!inSection) continue;
    const item = /^\s*(?:[-*]|\d+[.)])\s+(.*\S)\s*$/.exec(line);
    if (item !== null) {
      const text = item[1] ?? "";
      if (!isNone(text)) items.push(text);
    }
  }
  return items;
}

/**
 * Find the last JSON object that carries a verdict. Earlier objects, including fenced examples in an
 * echoed diff, must not decide the review.
 */
export function extractJsonObject(raw: string): unknown {
  const candidates: unknown[] = [];
  for (const match of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const parsed = tryParse(match[1] ?? "");
    if (parsed !== undefined) candidates.push(parsed);
  }
  const whole = tryParse(raw);
  if (whole !== undefined) candidates.push(whole);
  for (const slice of jsonObjectSlices(raw)) {
    const parsed = tryParse(slice);
    if (parsed !== undefined) candidates.push(parsed);
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    if (hasVerdict(candidates[i])) return candidates[i];
  }
  return candidates.at(-1);
}

function tryParse(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function hasVerdict(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return normalizeVerdict((value as Record<string, unknown>)["verdict"]) !== undefined;
}

/** Balanced `{...}` slices, including nested objects, skipping braces inside strings. */
function jsonObjectSlices(raw: string): string[] {
  const slices: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < raw.length; j++) {
      const ch = raw[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          slices.push(raw.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }
  return slices;
}

export function aggregateDisposition(reviewers: ReviewerReport[]): Disposition {
  if (reviewers.length === 0) return "CHANGES_REQUESTED";
  for (const reviewer of reviewers) {
    if (reviewer.failure !== undefined) return "CHANGES_REQUESTED";
    if (reviewer.verdict !== "PASS") return "CHANGES_REQUESTED";
    if (reviewer.material.length > 0) return "CHANGES_REQUESTED";
  }
  return "PASS";
}

export function formatReport(result: ReviewResult): string {
  const { pullRequest: pr, reviewers, disposition, headSha } = result;
  const lines = [
    `# Unshared-priors review of #${pr.number}`,
    "",
    `**Disposition:** ${disposition}`,
    `**Head:** \`${headSha}\``,
    `**PR:** ${pr.title} (${pr.url})`,
    "",
    "## Reviewers",
    "",
    "| Reviewer | Verdict | Material | Nits |",
    "| --- | --- | --- | --- |",
  ];
  for (const reviewer of reviewers) {
    const verdict = reviewer.failure === undefined ? reviewer.verdict : `FAILED (${reviewer.verdict})`;
    lines.push(`| ${reviewer.id} | ${verdict} | ${reviewer.material.length} | ${reviewer.nits.length} |`);
  }
  lines.push("", "## Material issues", "");
  const material = reviewers.flatMap((reviewer) => reviewer.material.map((issue) => `- **${reviewer.id}:** ${issue}`));
  lines.push(material.length === 0 ? "None." : material.join("\n"));
  lines.push("", "## Non-blocking notes", "");
  const nits = reviewers.flatMap((reviewer) => reviewer.nits.map((nit) => `- **${reviewer.id}:** ${nit}`));
  lines.push(nits.length === 0 ? "None." : nits.join("\n"));
  const machine = {
    disposition,
    headSha,
    pullRequest: pr.number,
    reviewers: reviewers.map((reviewer) => ({
      id: reviewer.id,
      verdict: reviewer.verdict,
      material: reviewer.material,
      nits: reviewer.nits,
      ...(reviewer.failure === undefined ? {} : { failure: reviewer.failure }),
    })),
  };
  lines.push(
    "",
    "```json review-disposition",
    JSON.stringify(machine, null, 2),
    "```",
    "",
    `<!-- review-disposition ${JSON.stringify({ disposition, headSha })} -->`,
    "",
  );
  return lines.join("\n");
}

export function commandFailure(result: CommandResult, label: string, timeoutMs: number): string | undefined {
  if (result.aborted) return `${label} timed out after ${timeoutMs}ms`;
  if (result.error !== undefined) return `${label} failed to start: ${result.error}`;
  if (result.code !== 0) {
    const detail = result.output.trim() === "" ? (result.stderr ?? "") : result.output;
    return `${label} exited ${result.code ?? "without a code"}: ${trimOutput(detail)}`;
  }
  return undefined;
}

const trimOutput = (output: string): string => {
  const text = output.trim();
  return text.length <= 500 ? text : `${text.slice(0, 500)}…`;
};

export async function fetchPullRequest(pr: number, repo: string | undefined, io: ReviewIo): Promise<PullRequest> {
  const view = await io.run(
    [
      "gh",
      "pr",
      "view",
      String(pr),
      "--json",
      "number,title,body,url,headRefOid,closingIssuesReferences",
      ...repoArgs(repo),
    ],
    { cwd: io.cwd, env: io.env, timeoutMs: GH_TIMEOUT_MS },
  );
  const viewFail = commandFailure(view, "gh pr view", GH_TIMEOUT_MS);
  if (viewFail !== undefined) throw new Error(viewFail);
  let meta: unknown;
  try {
    meta = JSON.parse(view.output) as unknown;
  } catch (error) {
    throw new Error(`gh pr view returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (meta === null || typeof meta !== "object" || Array.isArray(meta))
    throw new Error("gh pr view returned a non-object");
  const record = meta as Record<string, unknown>;
  const title = requiredString(record, "title");
  const body = typeof record["body"] === "string" ? record["body"] : "";
  const url = requiredString(record, "url");
  const headRefOid = requiredString(record, "headRefOid");
  const number = typeof record["number"] === "number" ? record["number"] : pr;
  const diff = await io.run(["gh", "pr", "diff", String(pr), ...repoArgs(repo)], {
    cwd: io.cwd,
    env: io.env,
    timeoutMs: GH_TIMEOUT_MS,
  });
  const diffFail = commandFailure(diff, "gh pr diff", GH_TIMEOUT_MS);
  if (diffFail !== undefined) throw new Error(diffFail);
  const checklist = io.readFile(join(io.cwd, "CLAUDE.md"));
  const pull: PullRequest = {
    number,
    title,
    body,
    url,
    headRefOid,
    issues: linkedIssues(title, body, record["closingIssuesReferences"]),
    diff: diff.output,
  };
  if (checklist !== undefined) pull.checklist = checklist;
  return pull;
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value === "") throw new Error(`gh pr view missing ${key}`);
  return value;
}

export async function runReviewers(pr: PullRequest, reviewers: ReviewerId[], io: ReviewIo): Promise<ReviewerReport[]> {
  const prompt = assemblePrompt(pr);
  return Promise.all(reviewers.map((id) => runOneReviewer(id, prompt, io)));
}

async function runOneReviewer(id: ReviewerId, prompt: string, io: ReviewIo): Promise<ReviewerReport> {
  if (id === "codex") return runCodexReviewer(prompt, io);
  const result = await io.run(reviewerArgv(id), {
    cwd: io.cwd,
    env: io.env,
    timeoutMs: REVIEWER_TIMEOUT_MS,
    stdin: prompt,
  });
  return reportFromRun(id, result);
}

async function runCodexReviewer(prompt: string, io: ReviewIo): Promise<ReviewerReport> {
  using lastMessage = tmpFile("codex-last-message.txt");
  const result = await io.run(reviewerArgv("codex", lastMessage.path), {
    cwd: io.cwd,
    env: io.env,
    timeoutMs: REVIEWER_TIMEOUT_MS,
    stdin: prompt,
  });
  const failure = commandFailure(result, "codex", REVIEWER_TIMEOUT_MS);
  if (failure !== undefined) {
    return {
      id: "codex",
      verdict: "CHANGES_REQUESTED",
      material: [failure],
      nits: [],
      failure,
      raw: result.output,
    };
  }
  // Parse only the last assistant message. stdout/stderr may echo the brief, including the diff.
  const raw = io.readFile(lastMessage.path);
  if (raw === undefined || raw.trim() === "") return unparseable("codex", result.output);
  return parseReviewerOutput("codex", raw);
}

function reportFromRun(id: ReviewerId, result: CommandResult): ReviewerReport {
  const failure = commandFailure(result, id, REVIEWER_TIMEOUT_MS);
  if (failure !== undefined) {
    return {
      id,
      verdict: "CHANGES_REQUESTED",
      material: [failure],
      nits: [],
      failure,
      raw: result.output,
    };
  }
  return parseReviewerOutput(id, result.output);
}

export async function postComment(pr: number, repo: string | undefined, body: string, io: ReviewIo): Promise<void> {
  using file = tmpFile("review-comment.md");
  writeFileSync(file.path, body);
  const result = await io.run(["gh", "pr", "comment", String(pr), "--body-file", file.path, ...repoArgs(repo)], {
    cwd: io.cwd,
    env: io.env,
    timeoutMs: GH_TIMEOUT_MS,
  });
  const failure = commandFailure(result, "gh pr comment", GH_TIMEOUT_MS);
  if (failure !== undefined) throw new Error(failure);
}

/** Run the review. Returns 0 on PASS, 1 on CHANGES_REQUESTED or reviewer failure, 2 on usage or fetch errors. */
export async function reviewPr(argv: string[], io: ReviewIo): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseReviewArgs(argv);
  } catch (error) {
    io.error(error instanceof Error ? error.message : String(error));
    io.error(USAGE);
    return 2;
  }
  if (args.help) {
    io.log(USAGE);
    return 0;
  }
  let pull: PullRequest;
  try {
    pull = await fetchPullRequest(args.pr, args.repo, io);
  } catch (error) {
    io.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const reviewers = await runReviewers(pull, args.reviewers, io);
  const result: ReviewResult = {
    disposition: aggregateDisposition(reviewers),
    headSha: pull.headRefOid,
    pullRequest: pull,
    reviewers,
  };
  const report = formatReport(result);
  io.log(report);
  if (args.post) {
    try {
      await postComment(args.pr, args.repo, report, io);
    } catch (error) {
      io.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  return result.disposition === "PASS" ? 0 : 1;
}

export function processEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) out[key] = value;
  return out;
}

export function readIfPresent(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/**
 * Run a command, optionally with stdin. `spawnCaptured` covers the no-stdin path (process groups,
 * unlinked capture files, abort). Reviewer briefs go on stdin so a large diff cannot overflow argv.
 */
export async function defaultRun(argv: readonly string[], options: RunOptions): Promise<CommandResult> {
  const timeout = timeoutSignal(options.timeoutMs);
  try {
    if (options.stdin === undefined) {
      const spawned = await spawnCaptured(argv, { cwd: options.cwd, env: options.env, signal: timeout.signal });
      return fromSpawn(spawned);
    }
    return await spawnWithStdin(argv, options, options.stdin, timeout.signal);
  } finally {
    timeout.clear();
  }
}

function fromSpawn(spawned: Awaited<ReturnType<typeof spawnCaptured>>): CommandResult {
  const result: CommandResult = { code: spawned.code, output: spawned.output, aborted: spawned.aborted };
  if (spawned.error !== undefined) result.error = spawned.error;
  return result;
}

function fromStdinSpawn(
  code: number | null,
  output: string,
  aborted: boolean,
  stderr: string,
  error?: string,
): CommandResult {
  const result: CommandResult = { code, output, aborted, stderr };
  if (error !== undefined) result.error = error;
  return result;
}

function timeoutSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/** SIGTERM a process group this run started. A group that already exited is not an error. */
export function endGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // The group exited between the abort and the signal.
  }
}

async function spawnWithStdin(
  argv: readonly string[],
  options: RunOptions,
  input: string,
  signal: AbortSignal,
): Promise<CommandResult> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env)) if (value !== undefined) env[key] = value;
  using brief = tmpFile("review-brief.txt");
  using capture = tmpFile("review-output.txt");
  using errors = tmpFile("review-stderr.txt");
  writeFileSync(brief.path, input);
  const outFd = openSync(capture.path, "w+");
  const errFd = openSync(errors.path, "w+");
  try {
    let child: Bun.Subprocess;
    try {
      child = Bun.spawn({
        cmd: [...argv],
        cwd: options.cwd,
        env,
        // A file avoids EPIPE when the child exits before a pipe write; Bun reports that outside try/catch.
        stdin: Bun.file(brief.path),
        stdout: outFd,
        stderr: errFd,
        detached: true,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fromStdinSpawn(null, "", false, "", message);
    }
    const aborted = await Promise.race([child.exited.then(() => false), abortPromise(signal)]);
    if (aborted) {
      endGroup(child.pid);
      await child.exited;
    }
    return fromStdinSpawn(
      child.exitCode,
      readFileSync(capture.path, "utf8"),
      aborted,
      readFileSync(errors.path, "utf8"),
    );
  } finally {
    closeSync(outFd);
    closeSync(errFd);
  }
}

function abortPromise(signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(true);
    else signal.addEventListener("abort", () => resolve(true), { once: true });
  });
}

export function defaultIo(): ReviewIo {
  return {
    cwd: process.cwd(),
    env: processEnv(),
    log: (text) => console.log(text),
    error: (text) => console.error(text),
    run: defaultRun,
    readFile: readIfPresent,
  };
}

/** CLI entry: tests pass `main = false` so importing the module does not run a review. */
export async function runCliEntry(
  main: boolean,
  argv: string[],
  io: ReviewIo,
  exit: (code: number) => void,
): Promise<void> {
  if (!main) return;
  exit(await reviewPr(argv, io));
}

if (import.meta.main) process.exit(await reviewPr(process.argv.slice(2), defaultIo()));
