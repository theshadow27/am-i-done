import { expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { type Gh, GhError } from "../../src/review/github.js";
import { recordingLogger } from "../../src/testing.js";
import { tmpDir } from "../../src/tmp.js";
import { main, type Protection } from "./protect.js";

const off = { enabled: false };
const on = { enabled: true };
const ours = [
  { context: "gate", app_id: 15368 },
  { context: "review-status", app_id: 15368 },
];

/** An answer of GitHub's, with the fields it adds and this does not read. */
const answer = (over: object = {}) => ({
  url: "https://api.github.com/x",
  required_signatures: off,
  enforce_admins: on,
  required_linear_history: off,
  allow_force_pushes: off,
  allow_deletions: off,
  block_creations: off,
  required_conversation_resolution: off,
  lock_branch: off,
  allow_fork_syncing: off,
  ...over,
});
const reviews = {
  dismiss_stale_reviews: true,
  require_code_owner_reviews: false,
  require_last_push_approval: false,
  required_approving_review_count: 2,
  dismissal_restrictions: { users: [{ login: "someone" }], teams: [{ slug: "team" }], apps: [{ slug: "app" }] },
};
const older = answer({
  required_status_checks: {
    strict: false,
    contexts: ["old", "gate"],
    checks: [
      { context: "old", app_id: null },
      { context: "gate", app_id: 7 },
    ],
  },
  required_pull_request_reviews: reviews,
});

/** A repository on GitHub whose protection is `before`, and what was sent to it. */
function github(before: object | undefined, { gate = "true", workflow = true } = {}) {
  let now = before;
  const sent: Protection[] = [];
  const gh: Gh = (args) => {
    const path = args.find((a) => a.startsWith("repos/")) ?? "";
    const reply = (): string => {
      if (args.includes("PUT")) {
        const body = JSON.parse(readFileSync(args.at(-1) ?? "", "utf8")) as Protection;
        sent.push(body);
        const flags = Object.entries(body).flatMap(([k, v]) => (typeof v === "boolean" ? [[k, { enabled: v }]] : []));
        now = {
          ...Object.fromEntries(flags),
          required_status_checks: body.required_status_checks,
          // It answers with whole users, teams and apps, where it takes their names.
          required_pull_request_reviews: now === undefined ? body.required_pull_request_reviews : reviews,
        };
        return "";
      }
      if (path.endsWith("/protection")) return JSON.stringify(now);
      if (path.includes("/check-runs")) return `${gate}\n`;
      if (path.includes("/contents/") && !workflow) throw new GhError("gh api exited 1: HTTP 404");
      if (path.endsWith("/branches/trunk")) return `${now !== undefined}\n`;
      return "trunk\n";
    };
    return new Promise((done) => done(reply()));
  };
  return { gh, sent };
}

async function run(argv: string[], gh: Gh) {
  const console = recordingLogger();
  const code = await main(argv, { cwd: "/", env: {}, console, isTTY: false }, gh);
  return { code, text: console.text() };
}

it("says what is missing, and sends nothing", async () => {
  const bare = github(undefined);
  const none = await run(["example/repo"], bare.gh);
  expect(none.code).toBe(1);
  expect(none.text.split("\n  - ")).toHaveLength(9);
  expect(none.text).toContain("force pushes are allowed");
  expect(none.text).toContain("the branch can be deleted");
  const some = await run(["example/repo"], github(older).gh);
  expect(some.text).toContain("`gate`, from GitHub Actions, is not required");
  expect(some.text).not.toContain("admins");
  const set = answer({
    ...older,
    required_status_checks: { strict: true, checks: ours },
    required_conversation_resolution: on,
  });
  expect(await run(["example/repo"], github(set).gh)).toEqual({ code: 0, text: "info trunk: all set" });
  expect(bare.sent).toEqual([]);
});

it("sets this repository's protection where there was none, and says how to undo it", async () => {
  using dir = tmpDir();
  const save = join(dir.path, "before.json");
  const { gh, sent } = github(undefined);
  const { code, text } = await run(["example/repo", "--apply", "--save", save], gh);
  expect(code).toBe(0);
  const undo = "gh api -X DELETE repos/example/repo/branches/trunk/protection";
  expect(text).toContain(undo);
  expect(JSON.parse(readFileSync(save, "utf8"))).toEqual({ protected: false, undo });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    required_status_checks: { strict: true, checks: ours },
    required_pull_request_reviews: { required_approving_review_count: 0 },
    enforce_admins: true,
    required_conversation_resolution: true,
    allow_force_pushes: false,
    restrictions: null,
  });
});

it("keeps what was required, and saves it in the form GitHub takes back", async () => {
  using dir = tmpDir();
  const save = join(dir.path, "before.json");
  const { gh, sent } = github(older);
  const { text } = await run(["example/repo", "--apply", "--save", save], gh);
  expect(text).toContain(`gh api -X PUT repos/example/repo/branches/trunk/protection --input "${save}"`);
  const kept = {
    required_approving_review_count: 2,
    dismissal_restrictions: { users: ["someone"], teams: ["team"], apps: ["app"] },
  };
  expect(sent[0]).toMatchObject({
    required_status_checks: { strict: true, checks: [{ context: "old", app_id: -1 }, ...ours] },
    required_pull_request_reviews: kept,
  });
  const saved: unknown = JSON.parse(readFileSync(save, "utf8"));
  expect(saved).toMatchObject({
    required_status_checks: {
      strict: false,
      checks: [
        { context: "old", app_id: -1 },
        { context: "gate", app_id: 7 },
      ],
    },
    required_pull_request_reviews: kept,
    enforce_admins: true,
    required_conversation_resolution: false,
  });
  expect(saved).not.toHaveProperty("url");

  const again = await run(["example/repo", "--apply", "--save", save], gh);
  expect(again).toEqual({ code: 2, text: `error ${save} exists: it may hold the settings from an earlier run` });
  expect(sent).toHaveLength(1);
});

it("does not require what cannot turn green yet", async () => {
  using dir = tmpDir();
  const save = join(dir.path, "before.json");
  for (const lacks of [{ gate: "false" }, { workflow: false }]) {
    const { gh, sent } = github(undefined, lacks);
    expect((await run(["example/repo", "--apply", "--save", save], gh)).code).toBe(2);
    expect(sent).toEqual([]);
    expect(existsSync(save)).toBe(false);
  }
});

it("refuses what it does not understand", async () => {
  const { gh, sent } = github(undefined);
  for (const argv of [
    [],
    ["repo"],
    ["example/repo", "x"],
    ["example/repo", "--apply"],
    ["example/repo", "--save", "f"],
  ])
    expect((await run(argv, gh)).code).toBe(2);
  expect((await run(["--help"], gh)).code).toBe(0);
  expect(sent).toEqual([]);
});
