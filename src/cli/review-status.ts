import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { loadConfig } from "../config.js";
import { evaluate, type Evaluation, type Verdict } from "../review/evaluate.js";
import { type Gh, GhError, readPull } from "../review/github.js";
import type { Io } from "./am-i-done.js";

export const USAGE = `Usage: am-i-done review-status <pr> [options]

Says whether a pull request may merge: a passing review of the head commit, the checks in done.toml's
[review] table, no open review threads, and a branch that is up to date. Only reads; needs \`gh\`.

  --repo <owner/name>   The repository (default: GH_REPO, else the current checkout's)
  --json                Print the verdict as JSON
  --actions <branch>    For the workflow: write the commit status to GITHUB_OUTPUT (state, description, sha).
                        It speaks for pull requests into this branch only, and leaves drafts to GitHub
  -h, --help            Show this help

Exit codes: 0 may merge, 1 not yet, 2 usage or configuration, 3 could not be read, 4 a person decides`;

const EXIT: Record<Verdict, number> = { merge: 0, wait: 1, decide: 4 };
const UNREADABLE = 3;
/** GitHub's limit on a commit status description. */
const DESCRIPTION_MAX = 140;
const GH_TIMEOUT_MS = 60_000;

/** `am-i-done review-status`. Returns the exit code. */
export async function reviewStatus(argv: string[], io: Io, gh: Gh = ghIn(io)): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      json: { type: "boolean" },
      actions: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    io.console.info(USAGE);
    return 0;
  }
  const [number, ...rest] = positionals;
  if (number === undefined || rest.length > 0 || !/^[1-9]\d*$/.test(number))
    throw new Error("review-status takes one pull request number");
  const statusFor = values.actions;
  if (statusFor === "") throw new Error("--actions needs the branch that requires the status");
  const { review } = await loadConfig(io.cwd);
  if (review.checks.length === 0)
    throw new Error('done.toml: [review] checks is empty. Name the CI checks a merge needs, such as checks = ["gate"]');

  const given = values.repo ?? io.env["GH_REPO"];
  if (given !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(given)) throw new Error("the repository must be owner/name");
  let result: Evaluation;
  try {
    const repo = given ?? (await currentRepo(gh));
    result = evaluate(await readPull(gh, repo, Number(number)), {
      ...review,
      ...(statusFor === undefined ? {} : { statusFor }),
    });
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    if (statusFor !== undefined) {
      toActions(io.env, "error", "the pull request could not be read: see the run", undefined, [why]);
      return 0;
    }
    io.console.error(`could not read pull request ${number}: ${why}`);
    return UNREADABLE;
  }

  if (statusFor !== undefined) {
    const { verdict, reasons, headSha } = result;
    const more = reasons.length > 1 ? ` (+${reasons.length - 1} more)` : "";
    const state = { merge: "success", wait: "pending", decide: "failure" }[verdict];
    toActions(io.env, state, `${verdict}: ${reasons[0]}${more}`, headSha, reasons);
    return 0;
  }
  if (values.json) io.console.info(JSON.stringify(result, null, 2));
  else io.console.info([`#${number}: ${result.verdict}`, ...result.reasons.map((r) => `  - ${r}`)].join("\n"));
  return EXIT[result.verdict];
}

/**
 * The step's outputs and summary. The reasons can hold a check name, which a pull request may choose,
 * or what gh said: each value is held to one line, so it cannot add an output, and nothing goes to the step's log,
 * where a line can be a workflow command.
 */
function toActions(
  env: Io["env"],
  state: string,
  description: string,
  sha: string | undefined,
  reasons: readonly string[],
): void {
  const output = env["GITHUB_OUTPUT"];
  if (output === undefined) throw new Error("--actions needs GITHUB_OUTPUT: it is for the workflow");
  const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
  const line = oneLine(description);
  const clipped = line.length <= DESCRIPTION_MAX ? line : `${line.slice(0, DESCRIPTION_MAX - 3)}...`;
  appendFileSync(output, `state=${state}\ndescription=${clipped}\n${sha === undefined ? "" : `sha=${sha}\n`}`);
  const summary = env["GITHUB_STEP_SUMMARY"];
  if (summary === undefined) return;
  const list = reasons.map((r) => `    ${oneLine(r)}`).join("\n");
  appendFileSync(summary, `### Review status: ${state}\n\n${list}\n`);
}

const currentRepo = async (gh: Gh) =>
  (await gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])).trim();

/** Every form of token gh can echo in an error. */
const TOKEN = /\b(gh[pousr]_\w{20,}|github_pat_\w{20,})/g;

export function ghIn(io: Io): Gh {
  return async (args) => {
    const child = Bun.spawn(["gh", ...args], {
      cwd: io.cwd,
      env: io.env,
      stdin: "ignore",
      stdout: "pipe",
      // Apart from stdout: gh prints hints there even when it succeeds.
      stderr: "pipe",
      timeout: GH_TIMEOUT_MS,
      ...(io.interrupt === undefined ? {} : { signal: io.interrupt }),
    });
    const [out, err, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    if (code === 0) return out;
    const said = err.replace(TOKEN, "<redacted>").trim().split("\n").slice(0, 5).join("\n");
    throw new GhError(`gh ${args.slice(0, 2).join(" ")} exited ${code}: ${said || "no message"}`);
  };
}
