#!/usr/bin/env bun
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { z } from "zod";

import type { Io } from "../../src/cli/am-i-done.js";
import { ghIn } from "../../src/cli/review-status.js";
import type { Gh } from "../../src/review/github.js";
import { tmpFile } from "../../src/tmp.js";

/**
 * The protection this repository has on `main`, for another repository's default branch. What is already required
 * there stays required: this adds to it.
 */

export const USAGE = `Usage: bun skills/zero-backlog/protect.ts <owner/name> [--apply --save <file>]

Says how the default branch's protection differs from am-i-done's own. Only reads, unless told to apply it.

  --apply         Set it. Refused until \`gate\` has passed on the default branch and review-status.yml is there
  --save <file>   Where the settings from before go: a new file, outside the repository
  -h, --help      Show this help

Exit codes: 0 all set, 1 something is missing, 2 refused or not readable`;

/** GitHub Actions. A check of the same name from anyone else does not count. */
const ACTIONS = 15368;
export const CHECKS = ["gate", "review-status"];

const enabled = z.object({ enabled: z.boolean() }).transform((s) => s.enabled);
const names = z
  .object({
    users: z.array(z.object({ login: z.string() })).transform((all) => all.map((u) => u.login)),
    teams: z.array(z.object({ slug: z.string() })).transform((all) => all.map((t) => t.slug)),
    apps: z.array(z.object({ slug: z.string() })).transform((all) => all.map((a) => a.slug)),
  })
  .optional();

/** What GitHub answers, turned into what it takes: the two differ, so the answer itself could not be sent back. */
const protection = z.object({
  required_status_checks: z
    .object({
      strict: z.boolean(),
      // Null is "any app", which has to be sent as -1: left out, GitHub picks one.
      checks: z
        .array(z.object({ context: z.string(), app_id: z.number().nullable() }))
        .transform((all) => all.map(({ context, app_id }) => ({ context, app_id: app_id ?? -1 }))),
    })
    .nullable()
    .default(null),
  required_pull_request_reviews: z
    .object({
      dismiss_stale_reviews: z.boolean(),
      require_code_owner_reviews: z.boolean(),
      require_last_push_approval: z.boolean(),
      required_approving_review_count: z.number(),
      dismissal_restrictions: names,
      bypass_pull_request_allowances: names,
    })
    .nullable()
    .default(null),
  restrictions: names.nullable().default(null),
  enforce_admins: enabled,
  required_linear_history: enabled,
  allow_force_pushes: enabled,
  allow_deletions: enabled,
  block_creations: enabled,
  required_conversation_resolution: enabled,
  lock_branch: enabled,
  allow_fork_syncing: enabled,
});
export type Protection = z.infer<typeof protection>;

/** A branch without protection. Anyone who can push can force push to it and delete it. */
const NONE: Protection = {
  required_status_checks: null,
  required_pull_request_reviews: null,
  restrictions: null,
  enforce_admins: false,
  required_linear_history: false,
  allow_force_pushes: true,
  allow_deletions: true,
  block_creations: false,
  required_conversation_resolution: false,
  lock_branch: false,
  allow_fork_syncing: false,
};

/** `before` with this repository's settings on top. */
export function withOurs(before: Protection): Protection {
  const others = before.required_status_checks?.checks.filter(({ context }) => !CHECKS.includes(context)) ?? [];
  return {
    ...before,
    required_status_checks: {
      strict: true,
      checks: [...others, ...CHECKS.map((context) => ({ context, app_id: ACTIONS }))],
    },
    // No approvals: GitHub does not let an author approve, and `review-status` holds the reviews.
    required_pull_request_reviews: before.required_pull_request_reviews ?? {
      dismiss_stale_reviews: false,
      require_code_owner_reviews: false,
      require_last_push_approval: false,
      required_approving_review_count: 0,
    },
    enforce_admins: true,
    allow_force_pushes: false,
    allow_deletions: false,
    required_conversation_resolution: true,
  };
}

/** What `now` lacks, a line each. */
export function missing(now: Protection): string[] {
  const checks = now.required_status_checks;
  const has = (name: string) => checks?.checks.some((c) => c.context === name && c.app_id === ACTIONS);
  const lacking: Array<[boolean, string]> = [
    ...CHECKS.map((name): [boolean, string] => [!has(name), `\`${name}\`, from GitHub Actions, is not required`]),
    [checks?.strict !== true, "a branch behind this one can merge"],
    [now.required_pull_request_reviews === null, "a push without a pull request is not refused"],
    [!now.required_conversation_resolution, "an open conversation does not stop a merge"],
    [!now.enforce_admins, "none of it holds for admins"],
    [now.allow_force_pushes, "force pushes are allowed"],
    [now.allow_deletions, "the branch can be deleted"],
  ];
  return lacking.filter(([lacks]) => lacks).map(([, line]) => line);
}

export async function protect(argv: string[], io: Pick<Io, "console">, gh: Gh): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: { apply: { type: "boolean" }, save: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    io.console.info(USAGE);
    return 0;
  }
  const [repo = "", ...rest] = positionals;
  if (rest.length > 0 || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("name one repository, as owner/name");
  if ((values.apply === true) !== (values.save !== undefined)) throw new Error("--apply and --save go together");

  const branch = (await gh(["api", `repos/${repo}`, "--jq", ".default_branch"])).trim();
  const at = `repos/${repo}/branches/${encodeURIComponent(branch)}`;
  const path = `${at}/protection`;
  const isProtected = z.boolean().parse(JSON.parse(await gh(["api", at, "--jq", ".protected"])));
  const read = async () => protection.parse(JSON.parse(await gh(["api", path])));
  const before = isProtected ? await read() : undefined;
  const report = (now: Protection) => {
    const lines = missing(now);
    io.console.info(lines.length === 0 ? `${branch}: all set` : [`${branch}:`, ...lines].join("\n  - "));
    return lines.length === 0 ? 0 : 1;
  };
  if (values.save === undefined) return report(before ?? NONE);

  const save = resolve(values.save);
  if (existsSync(save)) throw new Error(`${save} exists: it may hold the settings from an earlier run`);
  // Required before they can turn green, the two would block every merge, the one that brings them included.
  await gh(["api", `repos/${repo}/contents/.github/workflows/review-status.yml?ref=${encodeURIComponent(branch)}`]);
  const passed = await gh([
    "api",
    `repos/${repo}/commits/${encodeURIComponent(branch)}/check-runs?check_name=gate&app_id=${ACTIONS}`,
    "--jq",
    'any(.check_runs[]; .conclusion == "success")',
  ]);
  if (passed.trim() !== "true") throw new Error(`\`gate\` has not passed on ${branch}`);

  const undo = before ? `gh api -X PUT ${path} --input "${save}"` : `gh api -X DELETE ${path}`;
  writeFileSync(save, `${JSON.stringify(before ?? { protected: false, undo }, null, 2)}\n`);
  io.console.info(`saved the settings from before. To go back to them:\n  ${undo}`);
  {
    using body = tmpFile("protection.json");
    writeFileSync(body.path, JSON.stringify(withOurs(before ?? NONE)));
    await gh(["api", "-X", "PUT", path, "--input", body.path]);
  }
  return report(await read());
}

const SHELL: Io = { cwd: process.cwd(), env: process.env, console, isTTY: false };

/** Runs it, and puts what stopped it on one line. */
export async function main(argv: string[], io: Io = SHELL, gh: Gh = ghIn(io)): Promise<number> {
  try {
    return await protect(argv, io, gh);
  } catch (error) {
    io.console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
