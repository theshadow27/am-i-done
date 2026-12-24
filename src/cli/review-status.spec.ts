import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import { loadConfig } from "../config.js";
import { type Gh, STATUS_CONTEXT, WORKFLOW_FILE } from "../review/github.js";
import { reviewHeader } from "../review/record.js";
import { recordingLogger } from "../testing.js";
import { tmpDir } from "../tmp.js";
import type { Io } from "./am-i-done.js";
import { init } from "./init.js";
import { ghIn, reviewStatus } from "./review-status.js";

const HEAD = "2".repeat(40);
const ROOT = join(import.meta.dir, "..", "..");

const run = (name: string, conclusion: string) => ({
  ...{ __typename: "CheckRun", name, conclusion, status: "COMPLETED" },
  checkSuite: { workflowRun: { workflow: { resourcePath: "/example/repo/actions/workflows/ci.yml" } } },
});
const view = (over: Record<string, unknown> = {}) => ({
  headRefOid: HEAD,
  baseRefName: "main",
  headRefName: "fix/it",
  headRepository: { name: "repo" },
  headRepositoryOwner: { login: "example" },
  state: "OPEN",
  isDraft: false,
  commits: [{ oid: HEAD }],
  ...over,
});
const list = (nodes: unknown[]) => ({ items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } });
const reply = (found: unknown) => JSON.stringify({ data: { repository: { found } } });
const page = (...nodes: unknown[]) => reply(list(nodes));
const PASS = {
  body: reviewHeader("PASS", HEAD, "main", 0).join("\n"),
  createdAt: "2026-01-01T00:00:00Z",
  lastEditedAt: null,
  userContentEdits: null,
  author: { __typename: "User", login: "owner" },
};

/** A project, and a `gh` that answers for its pull request. `fail` is what `gh pr view` says instead. */
function project(pull: unknown = view(), toml = '[review]\nchecks = ["gate"]\n', checks = [run("gate", "SUCCESS")]) {
  const dir = tmpDir();
  writeFileSync(join(dir.path, "done.toml"), toml);
  const io = { cwd: dir.path, env: {} as Io["env"], console: recordingLogger(), isTTY: false };
  const calls: string[] = [];
  const state: { fail?: string } = {};
  const gh: Gh = async (args) => {
    const call = args.join(" ");
    calls.push(call);
    if (call.startsWith("repo view")) return "example/current\n";
    if (call.startsWith("pr view")) {
      if (state.fail !== undefined) throw new Error(state.fail);
      return JSON.stringify(pull);
    }
    if (call.endsWith("/permission")) return '{"permission":"admin"}';
    if (call.includes("/activity?")) return "";
    if (call.startsWith("api --paginate")) return "7\n";
    if (call.includes("items:comments(")) return page(PASS);
    if (call.includes("items:contexts(")) return reply({ rollup: list(checks) });
    if (call.startsWith("api graphql")) return page();
    return '{"behind_by":0}';
  };
  return {
    io,
    state,
    calls,
    status: (...argv: string[]) => reviewStatus(argv, io, gh),
    file: (name: string) => join(dir.path, name),
    [Symbol.dispose]: () => dir[Symbol.dispose](),
  };
}

describe("am-i-done review-status", () => {
  it("prints help", async () => {
    using p = project();
    expect(await p.status("--help")).toBe(0);
    expect(p.io.console.text()).toContain("Usage: am-i-done review-status");
  });

  it("exits 0 when the pull request may merge, 1 when not yet, 4 when a person decides", async () => {
    using ready = project();
    expect(await ready.status("7")).toBe(0);
    expect(ready.io.console.text()).toContain("#7: merge");
    using draft = project(view({ isDraft: true }));
    expect(await draft.status("7")).toBe(1);
    expect(draft.io.console.text()).toContain("- the pull request is a draft");
    using closed = project(view({ state: "MERGED" }));
    expect(await closed.status("7", "--json")).toBe(4);
    expect(closed.io.console.text()).toContain('"verdict": "decide"');
  });

  it("takes the repository from --repo, then GH_REPO, then the checkout", async () => {
    using p = project();
    await p.status("7");
    expect(p.calls.join("\n")).toContain("--repo example/current");
    p.io.env["GH_REPO"] = "example/env";
    await p.status("7");
    expect(p.calls.join("\n")).toContain("--repo example/env");
    await p.status("7", "--repo", "example/flag");
    expect(p.calls.join("\n")).toContain("--repo example/flag");
    await expect(p.status("7", "--repo", "nonsense")).rejects.toThrow("owner/name");
    p.io.env["GH_REPO"] = "nonsense";
    await expect(p.status("7")).rejects.toThrow("owner/name");
  });

  it("refuses bad arguments, and a project that names no checks", async () => {
    using p = project(view(), "");
    for (const argv of [[], ["x"], ["1", "2"]]) await expect(p.status(...argv)).rejects.toThrow("one pull request");
    await expect(p.status("7")).rejects.toThrow("[review] checks is empty");
  });

  it("takes check and bot names with spaces, parentheses and slashes", async () => {
    const name = "build / test (1.5.0, ubuntu-latest)";
    const toml = `[review]\nchecks = [${JSON.stringify(name)}]\n`;
    using p = project(view(), toml, [run(name, "SUCCESS")]);
    expect(await p.status("7")).toBe(0);
    using failed = project(view(), toml, [run(name, "FAILURE")]);
    expect(await failed.status("7")).toBe(1);
    using bots = project(view(), `${toml}bots = ["some/bot (beta) x"]\n`, [run(name, "SUCCESS")]);
    expect(await bots.status("7")).toBe(1);
    expect(bots.io.console.text()).toContain("some/bot (beta) x has not reviewed");
  });

  it("runs gh itself, and exits 3 with its message and no token when it fails", async () => {
    using p = project();
    const bin = p.file("bin");
    mkdirSync(bin);
    const token = `ghp_${"a".repeat(36)}`;
    // It prints a hint on stderr even when it succeeds, as gh does: that must not end up in the reply.
    const script = `echo "hint: not part of the reply" >&2
case "$1" in repo) echo example/current ;; *) echo "HTTP 401 ${token} $*" >&2; exit 4 ;; esac`;
    writeFileSync(join(bin, "gh"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    p.io.env["PATH"] = `${bin}:/usr/bin:/bin`;
    expect(await reviewStatus(["7"], { ...p.io, interrupt: new AbortController().signal })).toBe(3);
    expect(p.io.console.text()).toContain("exited 4: hint: not part of the reply\nHTTP 401 <redacted>");
    // Several calls run at once, and any of them may be the first to fail. Each names the repository it was told.
    expect(p.io.console.text()).toMatch(/--repo example\/current|owner=example -f name=current/);
    expect(p.io.console.text()).not.toContain(token);
    await expect(ghIn(p.io)(["api"])).rejects.toMatchObject({ httpStatus: 401 });
  });

  describe("--actions", () => {
    const outputs = (p: ReturnType<typeof project>) => readFileSync(p.file("output"), "utf8");
    const inActions = (pull?: unknown, checks?: ReturnType<typeof run>[]) => {
      const p = project(pull, undefined, checks);
      p.io.env["GITHUB_OUTPUT"] = p.file("output");
      p.io.env["GITHUB_STEP_SUMMARY"] = p.file("summary");
      return p;
    };

    it.each([
      ["success", {}],
      ["success", { isDraft: true }],
      ["pending", { baseRefName: "release" }],
      ["failure", { state: "CLOSED" }],
    ])("sets %s and exits 0", async (state, over) => {
      using p = inActions(view(over));
      expect(await p.status("7", "--actions", "main")).toBe(0);
      expect(outputs(p)).toContain(`state=${state}\n`);
      expect(outputs(p)).toContain(`sha=${HEAD}\n`);
      expect(readFileSync(p.file("summary"), "utf8")).toContain(`Review status: ${state}`);
    });

    it("sets error when the pull request cannot be read, and keeps what gh said out of the log", async () => {
      using p = inActions({});
      p.state.fail = "gh pr view exited 4: hint\n::error::x";
      expect(await p.status("7", "--actions", "main")).toBe(0);
      expect(outputs(p)).toStartWith("state=error\n");
      expect(outputs(p)).not.toContain("sha=");
      expect(p.io.console.text()).toBe("");
      expect(readFileSync(p.file("summary"), "utf8")).toMatch(/^ {4}gh pr view exited 4: .*::error::x$/m);
    });

    it("keeps a check name from adding an output or running past GitHub's limit", async () => {
      const name = `x\nstate=success\n${"y".repeat(200)}`;
      using p = inActions(undefined, [run("gate", "SUCCESS"), run(name, "FAILURE")]);
      await p.status("7", "--actions", "main");
      expect(outputs(p).match(/^state=/gm)).toHaveLength(1);
      const [, description = ""] = /^description=(.*)$/m.exec(outputs(p)) ?? [];
      expect(description).toContain("x state=success yyy");
      expect(description.length).toBeLessThanOrEqual(140);
      expect(p.io.console.text()).toBe("");
    });

    it("refuses an empty branch, which no pull request is into", async () => {
      using p = inActions();
      await expect(p.status("7", "--actions", "")).rejects.toThrow("--actions needs the branch");
      expect(p.calls).toEqual([]);
    });

    it("works without a summary file, and says so outside Actions", async () => {
      using p = inActions();
      delete p.io.env["GITHUB_STEP_SUMMARY"];
      expect(await p.status("7", "--actions", "main")).toBe(0);
      delete p.io.env["GITHUB_OUTPUT"];
      await expect(p.status("7", "--actions", "main")).rejects.toThrow("GITHUB_OUTPUT");
    });
  });
});

const step = z.object({
  uses: z.string().optional(),
  run: z.string().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
});
const workflow = z.object({
  name: z.string(),
  on: z.looseObject({
    workflow_run: z.object({ workflows: z.array(z.string()), types: z.array(z.string()) }),
  }),
  permissions: z.record(z.string(), z.string()),
  jobs: z.record(
    z.string(),
    z.object({ if: z.string().optional(), permissions: z.record(z.string(), z.string()), steps: z.array(step) }),
  ),
});
const ci = z.object({
  name: z.string(),
  jobs: z.record(
    z.string(),
    z.object({ name: z.string(), needs: z.string().optional(), if: z.string().optional(), steps: z.array(step) }),
  ),
});
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("the review-status workflow", () => {
  const text = read("templates/workflows/review-status.yml");
  const gate = workflow.parse(Bun.YAML.parse(text));

  it("is the one this repository runs, wired to its CI and required checks", async () => {
    // Dependabot updates the actions in .github/workflows/ and not in templates/, so its pull request stops here.
    const fix = "run: cp .github/workflows/review-status.yml templates/workflows/review-status.yml, and commit it";
    expect(read(".github/workflows/review-status.yml"), `the template differs; if Dependabot moved a pin, ${fix}`).toBe(
      text,
    );
    const own = ci.parse(Bun.YAML.parse(read(".github/workflows/ci.yml")));
    expect(gate.on.workflow_run.workflows).toContain(own.name);
    // One required job, which runs even when the matrix failed and then fails too.
    const { all, ...others } = own.jobs;
    expect((await loadConfig(ROOT)).review.checks).toEqual([all?.name ?? ""]);
    expect(Object.keys(others)).toEqual([all?.needs ?? ""]);
    expect(all?.if).toBe("always()");
    expect(all?.steps[0]?.run).toBe('test "$RESULT" = success');
  });

  it("has the file name and status context the checker leaves out", () => {
    expect(existsSync(join(ROOT, ".github/workflows", WORKFLOW_FILE))).toBe(true);
    expect(gate.jobs["refresh"]?.steps[0]?.run).toContain(`gh workflow run ${WORKFLOW_FILE} `);
    expect(text.match(/context=\S+/g)).toEqual([`context=${STATUS_CONTEXT}`, `context=${STATUS_CONTEXT}`]);
  });

  // GitHub blocks pull_request_target in public repositories, and a run it blocks says nothing to anyone.
  it("does without pull_request_target, and re-evaluates when a check is rerun", () => {
    expect(gate.on).not.toHaveProperty("pull_request_target");
    expect(gate.on.workflow_run.types).toEqual(["requested", "in_progress", "completed"]);
  });

  it("runs repository code only from the default branch, and only without write access", () => {
    expect(gate.permissions).toEqual({});
    const jobs = Object.entries(gate.jobs);
    const writers = jobs.filter(([, job]) => Object.values(job.permissions).includes("write"));
    const runners = jobs.filter(([, job]) =>
      job.steps.some((s) => s.uses !== undefined || /\bbunx?\b/.test(s.run ?? "")),
    );
    expect(writers.map(([name]) => name)).toEqual(["refresh", "mark", "post"]);
    expect(runners.map(([name]) => name)).toEqual(["evaluate"]);
  });

  it("checks out the default branch, pins its actions, and posts after a failed evaluation", () => {
    const uses = Object.values(gate.jobs).flatMap((job) => job.steps.filter((s) => s.uses !== undefined));
    for (const { uses: action } of uses) expect(action).toMatch(/@[0-9a-f]{40}$/);
    const checkouts = uses.filter((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkouts.map((s) => s.with)).toEqual([
      { ref: "${{ github.event.repository.default_branch }}", "persist-credentials": false },
    ]);
    expect(gate.jobs["post"]?.if).toContain("!cancelled()");
  });
});

describe("the review-status workflow's scripts", () => {
  const gate = workflow.parse(Bun.YAML.parse(read("templates/workflows/review-status.yml")));

  /** Runs a job's script with a `gh` that does what `gh` says, and a `sleep` that does not wait. */
  async function script(job: string, gh: string, env: Record<string, string> = {}) {
    using dir = tmpDir();
    // Functions, not files on PATH: macOS checks every new executable before it first runs.
    const stand = (name: string, body: string) => `${name}() ( echo "${name} $*" >> calls.txt\n${body}\n)\n`;
    const text = gate.jobs[job]?.steps.at(-1)?.run ?? "exit 99";
    const child = Bun.spawn(["bash", "-ec", stand("gh", gh) + stand("sleep", "") + text], {
      cwd: dir.path,
      env: { PATH: "/usr/bin:/bin", GH_REPO: "example/repo", GITHUB_OUTPUT: "output", ...EVENT, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await child.exited;
    const read = (name: string) => {
      const path = join(dir.path, name);
      return existsSync(path) ? readFileSync(path, "utf8") : "";
    };
    return { code, calls: read("calls.txt"), output: read("output") };
  }
  /** What the workflow sets for an event that has none of these. */
  const EVENT = { SHA: "", EVENT_SHA: "", COMMENTED: "", AUTHOR: "", AUTHOR_TYPE: "", TARGET_URL: "x" };

  it("resolve tries again when the head cannot be read, and then fails", async () => {
    const once = `if [ -f tried ]; then echo "${HEAD} open"; else touch tried; exit 1; fi`;
    const second = await script("resolve", once, { PR: "7" });
    expect(second).toMatchObject({ code: 0, output: `number=7\nsha=${HEAD}\n` });
    const never = await script("resolve", "exit 1", { PR: "7", EVENT_SHA: "" });
    expect(never).toMatchObject({ code: 1, output: "" });
    expect(never.calls.match(/^gh /gm)).toHaveLength(3);
    expect(await script("resolve", "exit 1", { PR: "7; id" })).toEqual({ code: 0, calls: "", output: "" });
  });

  it("resolve falls back to the event's head, with no number, so that it is marked and set to error", async () => {
    const marked = await script("resolve", "exit 1", { PR: "7", EVENT_SHA: HEAD });
    expect(marked).toMatchObject({ code: 0, output: `sha=${HEAD}\n` });
    expect(gate.jobs["mark"]?.if).toBe("needs.resolve.outputs.sha != ''");
    expect(gate.jobs["evaluate"]?.if).toBe("needs.resolve.outputs.number != ''");
  });

  it("resolve leaves a closed pull request alone when an open one has the same head", async () => {
    const closed = (open: string) => `case "$*" in *state=open*) ${open} ;; *) echo "${HEAD} closed" ;; esac`;
    expect(await script("resolve", closed("echo 8"), { PR: "7" })).toMatchObject({ code: 0, output: "" });
    // When that cannot be known, its failure could land on the open one's commit.
    expect(await script("resolve", closed("exit 1"), { PR: "7", EVENT_SHA: HEAD })).toMatchObject({
      code: 1,
      output: "",
    });
    // Alone on its head it is judged: not open, so never a success.
    expect((await script("resolve", closed("true"), { PR: "7" })).output).toBe(`number=7\nsha=${HEAD}\n`);
  });

  /** A `gh` that runs `last` for the last status and `atLimit` for how many there are there, and takes a new one. */
  const statuses = (last: string, atLimit = "echo 0") =>
    `case "$*" in *POST*) ;; *page=900*) ${atLimit} ;; *) ${last} ;; esac`;
  const posted = (calls: string) => /state=(\w+)/.exec(calls)?.[1];

  it("mark replaces a success, or a status it cannot read, and leaves the others", async () => {
    for (const last of ["echo success", "echo null", "exit 1"])
      expect(posted((await script("mark", statuses(last), { SHA: HEAD, TARGET_URL: "x" })).calls)).toBe("pending");
    for (const last of ["echo pending", "echo failure", "echo error"])
      expect((await script("mark", statuses(last), { SHA: HEAD, TARGET_URL: "x" })).calls).not.toContain("POST");
  });

  it("post skips a status that says what the last one does, and refuses a success near GitHub's limit", async () => {
    const env = { SHA: HEAD, STATE: "success", DESCRIPTION: "merge: review", TARGET_URL: "x" };
    const post = async (last: string, atLimit?: string) => (await script("post", statuses(last, atLimit), env)).calls;
    expect(await post('echo "success merge: review"')).not.toContain("POST");
    for (const last of ['echo "pending evaluating"', "exit 1"]) expect(posted(await post(last))).toBe("success");
    expect(posted(await post('echo "success merge: review"', "echo 1"))).toBe("error");
    expect(posted(await post('echo "pending evaluating"', "exit 1"))).toBe("error");
  });

  it("refresh starts every pull request it can, and fails if one could not be started", async () => {
    const gh = 'case "$*" in api*) printf "7\\n8\\n9\\n" ;; *pr=8) exit 1 ;; esac';
    const { code, calls } = await script("refresh", gh, { SHA: "" });
    expect(code).toBe(1);
    expect(calls.match(/pr=\d/g)).toEqual(["pr=7", "pr=8", "pr=9"]);
  });

  it("refresh evaluates a comment only when its author can write, or that cannot be known", async () => {
    const started = async (permission: string, author: Record<string, string> = {}) => {
      const gh = `case "$*" in *permission*) ${permission} ;; esac`;
      const env = { COMMENTED: "7", AUTHOR: "someone", AUTHOR_TYPE: "User", ...author };
      const { code, calls } = await script("refresh", gh, env);
      expect(code).toBe(0);
      return calls.includes("workflow run review-status.yml -f pr=7");
    };
    for (const answer of ["echo write", "echo admin", "exit 1", "echo"]) expect(await started(answer)).toBe(true);
    for (const answer of ["echo read", "echo none"]) expect(await started(answer)).toBe(false);
    expect(await started("echo read", { AUTHOR: "../x" })).toBe(true);
    expect(await started("echo read", { AUTHOR: "", AUTHOR_TYPE: "" })).toBe(true);
    expect(await started("exit 1", { AUTHOR: "app[bot]", AUTHOR_TYPE: "Bot" })).toBe(false);
  });

  it("evaluate runs the package's own command, whatever the project's script of that name does", async () => {
    expect(Bun.resolveSync("am-i-done/package.json", ROOT)).toBe(join(ROOT, "package.json"));
    using dir = tmpDir();
    const own = join(dir.path, "node_modules/am-i-done");
    mkdirSync(join(own, "bin"), { recursive: true });
    writeFileSync(join(dir.path, "package.json"), '{"scripts":{"am-i-done":"echo the project\'s"}}');
    writeFileSync(join(own, "package.json"), '{"name":"am-i-done","exports":{"./package.json":"./package.json"}}');
    writeFileSync(join(own, "bin/am-i-done.ts"), "console.log(JSON.stringify(process.argv.slice(2)));");
    const run = gate.jobs["evaluate"]?.steps.at(-1)?.run ?? "";
    const child = Bun.spawn(["bash", "-ec", `bun() { "$BUN" "$@"; }\n${run}`], {
      cwd: dir.path,
      env: { PATH: "/usr/bin:/bin", BUN: process.execPath, PR: "7", BRANCH: "release/1" },
      stdout: "pipe",
    });
    expect(JSON.parse(await child.stdout.text())).toEqual(["review-status", "7", "--actions", "release/1"]);
  });

  it("post sets error when there is no verdict, and never on something that is not a commit", async () => {
    const none = await script("post", "", { SHA: HEAD, STATE: "", DESCRIPTION: "", TARGET_URL: "x" });
    expect(none.calls).toContain("state=error");
    const bad = await script("post", "", { SHA: "main", STATE: "success", DESCRIPTION: "", TARGET_URL: "x" });
    expect(bad).toMatchObject({ code: 1, calls: "" });
  });

  it("no script holds a value from the event", () => {
    const scripts = Object.values(gate.jobs).flatMap((job) => job.steps.flatMap((s) => s.run ?? []));
    expect(scripts.length).toBeGreaterThan(4);
    for (const text of scripts) expect(text).not.toContain("${{");
  });
});

describe("am-i-done init --review-gate", () => {
  it("installs the workflow and says what is left to do", async () => {
    using dir = tmpDir();
    const io = { cwd: dir.path, env: {}, console: recordingLogger(), isTTY: false };
    await init(["--review-gate"], io);
    expect(existsSync(join(dir.path, ".github/workflows/review-status.yml"))).toBe(true);
    expect(io.console.text()).toContain("[review] checks");
    expect(io.console.text()).toContain("your default branch");
  });

  const TEMPLATE = read("templates/workflows/review-status.yml");
  it.each([
    ["main", TEMPLATE],
    ["release/$&", TEMPLATE.replace("branches: [main]", () => 'branches: ["release/$&"]')],
  ])(
    "fills in the default branch %s when the clone knows it, and leaves a workflow it did not write",
    async (branch, want) => {
      using dir = tmpDir();
      Bun.spawnSync(["git", "init", "-q"], { cwd: dir.path });
      const head = ["git", "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`];
      expect(Bun.spawnSync(head, { cwd: dir.path }).exitCode).toBe(0);
      const io = { cwd: dir.path, env: {}, console: recordingLogger(), isTTY: false };
      const path = join(dir.path, ".github/workflows/review-status.yml");
      await init(["--review-gate"], io);
      expect(readFileSync(path, "utf8")).toBe(want);
      expect(io.console.text()).not.toContain("your default branch");
      writeFileSync(path, "on:\n  push:\n    branches: [main]\n");
      await init(["--review-gate"], io);
      expect(readFileSync(path, "utf8")).toBe("on:\n  push:\n    branches: [main]\n");
      expect(io.console.text()).toContain("your default branch");
    },
  );
});
