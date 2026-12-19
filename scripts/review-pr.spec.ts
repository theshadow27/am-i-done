import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "../src/tmp.js";
import {
  aggregateDisposition,
  assemblePrompt,
  commandFailure,
  defaultIo,
  defaultRun,
  endGroup,
  extractJsonObject,
  fetchPullRequest,
  formatReport,
  linkedIssues,
  parseReviewArgs,
  parseReviewerOutput,
  parseReviewers,
  processEnv,
  readIfPresent,
  repoArgs,
  REVIEWER_TIMEOUT_MS,
  reviewerArgv,
  type ReviewerReport,
  type ReviewIo,
  reviewPr,
  type ReviewResult,
  runCliEntry,
  runReviewers,
  STANDING_CHECKLIST,
  USAGE,
} from "./review-pr.js";

const META = {
  number: 12,
  title: "Add a widget",
  body: "Fixes #3\nAlso see #9.",
  url: "https://example.com/example/repo/pull/12",
  headRefOid: "abc123def456",
  closingIssuesReferences: [{ number: 3, title: "Widgets", url: "https://example.com/example/repo/issues/3" }],
};

const passJson = (nits: string[] = []) => JSON.stringify({ verdict: "PASS", material: [], nits });
const blockJson = (issue: string) => JSON.stringify({ verdict: "CHANGES_REQUESTED", material: [issue], nits: [] });

function recordingIo(
  cwd: string,
  run: ReviewIo["run"],
  files: Record<string, string> = {},
): ReviewIo & { logs: string[]; errors: string[] } {
  const logs: string[] = [];
  const errors: string[] = [];
  return {
    cwd,
    env: { PATH: process.env["PATH"] },
    logs,
    errors,
    log: (text) => void logs.push(text),
    error: (text) => void errors.push(text),
    run,
    readFile: (path) => (path in files ? files[path] : readIfPresent(path)),
  };
}

function ghAndReviewers(options: {
  meta?: unknown;
  diff?: string;
  view?: Partial<{ code: number | null; output: string; aborted: boolean; error: string }>;
  diffResult?: Partial<{ code: number | null; output: string; aborted: boolean; error: string }>;
  claude?: string;
  claudeStderr?: string;
  codex?: string;
  /** Mixed stdout/stderr Codex would otherwise print, including an echoed brief. */
  codexTrace?: string;
  claudeFail?: Partial<{ code: number | null; output: string; aborted: boolean; error: string }>;
  commentFail?: boolean;
  calls?: { argv: readonly string[]; stdin?: string }[];
}): ReviewIo["run"] {
  return async (argv, runOptions) => {
    options.calls?.push({ argv, ...(runOptions.stdin === undefined ? {} : { stdin: runOptions.stdin }) });
    const cmd = argv[0];
    if (cmd === "gh" && argv[1] === "pr" && argv[2] === "view") {
      return {
        code: 0,
        output: JSON.stringify(options.meta ?? META),
        aborted: false,
        ...options.view,
      };
    }
    if (cmd === "gh" && argv[1] === "pr" && argv[2] === "diff") {
      return { code: 0, output: options.diff ?? "diff --git a/a.ts b/a.ts\n", aborted: false, ...options.diffResult };
    }
    if (cmd === "gh" && argv[1] === "pr" && argv[2] === "comment") {
      if (options.commentFail) return { code: 1, output: "cannot comment", aborted: false };
      return { code: 0, output: "commented", aborted: false };
    }
    if (cmd === "claude") {
      if (options.claudeFail !== undefined) {
        return { code: 1, output: "", aborted: false, ...options.claudeFail };
      }
      return {
        code: 0,
        output: options.claude ?? passJson(["rename x"]),
        aborted: false,
        ...(options.claudeStderr === undefined ? {} : { stderr: options.claudeStderr }),
      };
    }
    if (cmd === "codex") {
      const last = options.codex ?? passJson();
      const flag = argv.indexOf("--output-last-message");
      const path = flag === -1 ? undefined : argv[flag + 1];
      if (path !== undefined) writeFileSync(path, last);
      return { code: 0, output: options.codexTrace ?? last, aborted: false };
    }
    return { code: 1, output: `unexpected ${argv.join(" ")}`, aborted: false };
  };
}

describe("parseReviewArgs", () => {
  it("reads the pull request number and defaults", () => {
    expect(parseReviewArgs(["12"])).toEqual({ help: false, post: false, pr: 12, reviewers: ["claude", "codex"] });
  });

  it("reads --post, --repo, and --reviewers", () => {
    expect(parseReviewArgs(["7", "--post", "--repo", "example/repo", "--reviewers", "codex, claude, claude"])).toEqual({
      help: false,
      post: true,
      pr: 7,
      repo: "example/repo",
      reviewers: ["codex", "claude"],
    });
  });

  it("returns help without requiring a number", () => {
    expect(parseReviewArgs(["--help"]).help).toBe(true);
    expect(parseReviewArgs(["-h"]).help).toBe(true);
  });

  it("rejects a missing number, a bad number, a bad repo, and an unknown reviewer", () => {
    expect(() => parseReviewArgs([])).toThrow("exactly one pull request number");
    expect(() => parseReviewArgs(["12", "13"])).toThrow("exactly one pull request number");
    expect(() => parseReviewArgs(["0"])).toThrow("positive integer");
    expect(() => parseReviewArgs(["nope"])).toThrow("positive integer");
    expect(() => parseReviewArgs(["1", "--repo", "nopath"])).toThrow("owner/name");
    expect(() => parseReviewArgs(["1", "--reviewers", "claude,other"])).toThrow("unknown reviewer");
    expect(() => parseReviewers("")).toThrow("at least one reviewer");
    expect(() => parseReviewers(" , ")).toThrow("at least one reviewer");
  });
});

describe("reviewerArgv", () => {
  it("uses non-interactive headless invocations", () => {
    expect(reviewerArgv("claude").slice(0, 4)).toEqual(["claude", "--model", "sonnet", "-p"]);
    expect(reviewerArgv("claude")).not.toContain("--bare");
    expect(reviewerArgv("claude")).toContain("--no-session-persistence");
    expect(reviewerArgv("codex", "last-message.txt").slice(0, 2)).toEqual(["codex", "exec"]);
    expect(reviewerArgv("codex", "last-message.txt")).toContain("--ephemeral");
    expect(reviewerArgv("codex", "last-message.txt")).toContain("--output-last-message");
    expect(reviewerArgv("codex", "last-message.txt")).toContain("last-message.txt");
    expect(reviewerArgv("codex", "last-message.txt").at(-1)).toBe("-");
    expect(() => reviewerArgv("codex")).toThrow("last-message path");
  });
});

describe("assemblePrompt", () => {
  const pr = {
    number: 12,
    title: "Add a widget",
    body: "Fixes #3",
    url: "https://example.com/pull/12",
    headRefOid: "abc",
    issues: [{ number: 3, title: "Widgets", url: "https://example.com/issues/3" }, { number: 9 }],
    diff: "diff --git a/a.ts b/a.ts\n",
    checklist: "# Checklist\nDo the thing.\n",
  };

  it("includes the PR, the checklist, and unshared-priors rules", () => {
    const prompt = assemblePrompt(pr);
    expect(prompt).toContain("unshared-priors");
    expect(prompt).toContain("author's session history");
    expect(prompt).toContain("Add a widget");
    expect(prompt).toContain("diff --git a/a.ts b/a.ts");
    expect(prompt).toContain("# Checklist");
    expect(prompt).toContain(STANDING_CHECKLIST);
    expect(prompt).toContain("#3 Widgets");
    expect(prompt).toContain("#9");
    expect(prompt).toContain("material problems");
    expect(prompt).toContain("Nits must not cause CHANGES_REQUESTED");
    expect(prompt).toContain("best judgment for nits");
    expect(prompt).toContain("strictly generic");
    expect(prompt).toContain("Never mention any specific consumer repository, private project");
    expect(prompt).toContain("audit the entire diff thoroughly");
    expect(prompt).toContain("report all material issues in a single pass");
    expect(prompt).toContain("Do not stop after finding the first problem");
    expect(prompt).not.toContain("codex said");
  });

  it("says when CLAUDE.md, the body, the diff, or issues are missing", () => {
    const prompt = assemblePrompt({ ...pr, body: "  ", diff: "", issues: [], checklist: "  " });
    expect(prompt).toContain("(empty)");
    expect(prompt).toContain("(empty diff)");
    expect(prompt).toContain("(none referenced)");
    expect(prompt).toContain("No CLAUDE.md was present");
    expect(
      assemblePrompt({
        number: pr.number,
        title: pr.title,
        body: pr.body,
        url: pr.url,
        headRefOid: pr.headRefOid,
        issues: pr.issues,
        diff: pr.diff,
      }),
    ).toContain("No CLAUDE.md was present");
  });
});

describe("linkedIssues", () => {
  it("merges closing references with #n mentions and skips junk", () => {
    expect(
      linkedIssues("See #4", "Fixes #3 and #4", [
        { number: 3, title: "Widgets", url: "https://example.com/3" },
        { number: 0 },
        { nope: true },
        null,
        "x",
        { number: 8, title: 1, url: 2 },
      ]),
    ).toEqual([{ number: 3, title: "Widgets", url: "https://example.com/3" }, { number: 4 }, { number: 8 }]);
    expect(linkedIssues("none", "none", undefined)).toEqual([]);
  });
});

describe("parseReviewerOutput", () => {
  it("reads a JSON verdict, including fenced JSON and object issues", () => {
    const report = parseReviewerOutput(
      "claude",
      'Here you go:\n```json\n{"verdict":"pass","material":[],"nits":[{"title":"Name","detail":"x is vague"},{"title":"Only title"},{"body":"from body"},{"message":"from message"}, 1]}\n```\n',
    );
    expect(report.verdict).toBe("PASS");
    expect(report.nits).toEqual(["Name: x is vague", "Only title", "from body", "from message", "1"]);
  });

  it("treats material issues as blocking even when the verdict says PASS", () => {
    const report = parseReviewerOutput(
      "codex",
      JSON.stringify({ verdict: "PASS", material: "the test never fails", nits: "none" }),
    );
    expect(report.verdict).toBe("CHANGES_REQUESTED");
    expect(report.material).toEqual(["the test never fails"]);
    expect(report.nits).toEqual([]);
  });

  it("reads a text verdict with material and nit sections", () => {
    const raw = [
      "VERDICT: CHANGES_REQUESTED",
      "Material issues:",
      "- misses the empty case",
      "- none",
      "Nits:",
      "- rename tmp",
      "Notes:",
      "- ignored after nits?",
    ].join("\n");
    const report = parseReviewerOutput("claude", raw);
    expect(report.verdict).toBe("CHANGES_REQUESTED");
    expect(report.material).toEqual(["misses the empty case"]);
  });

  it("fails closed on a loose PASS token in prose", () => {
    const cannot = parseReviewerOutput("claude", "I cannot PASS this change until the bug is fixed.");
    expect(cannot.verdict).toBe("CHANGES_REQUESTED");
    expect(cannot.failure).toBe("unparseable reviewer output");
    const echoed = parseReviewerOutput("claude", "Return PASS only when there are zero material issues.");
    expect(echoed.failure).toBe("unparseable reviewer output");
  });

  it("accepts an anchored VERDICT line and alternate JSON keys", () => {
    expect(parseReviewerOutput("claude", "VERDICT: PASS\n").verdict).toBe("PASS");
    const alt = parseReviewerOutput(
      "codex",
      JSON.stringify({ verdict: "changes requested", materialIssues: ["bug"], notes: ["nit"] }),
    );
    expect(alt.verdict).toBe("CHANGES_REQUESTED");
    expect(alt.material).toEqual(["bug"]);
    expect(alt.nits).toEqual(["nit"]);
    const snake = parseReviewerOutput(
      "claude",
      JSON.stringify({ verdict: "CHANGESREQUESTED", material_issues: [], nonBlocking: [] }),
    );
    expect(snake.verdict).toBe("CHANGES_REQUESTED");
  });

  it("fails closed on unparseable output, non-objects, and unknown verdicts", () => {
    expect(parseReviewerOutput("claude", "looks fine to me").failure).toBe("unparseable reviewer output");
    expect(parseReviewerOutput("claude", "[]").failure).toBe("unparseable reviewer output");
    expect(parseReviewerOutput("claude", '{"verdict":"MAYBE"}').failure).toBe("unparseable reviewer output");
    expect(parseReviewerOutput("claude", '{"verdict":1}').failure).toBe("unparseable reviewer output");
    expect(parseReviewerOutput("claude", "null").failure).toBe("unparseable reviewer output");
  });

  it("treats empty, none, and non-array material values", () => {
    const empty = parseReviewerOutput("claude", JSON.stringify({ verdict: "PASS", material: "", nits: null }));
    expect(empty.material).toEqual([]);
    const obj = parseReviewerOutput(
      "claude",
      JSON.stringify({ verdict: "PASS", material: { title: "", detail: "" }, nits: [{}] }),
    );
    expect(obj.verdict).toBe("CHANGES_REQUESTED");
    expect(obj.nits[0]).toBe("{}");
  });
});

describe("extractJsonObject", () => {
  it("returns undefined when nothing parses", () => {
    expect(extractJsonObject("no braces")).toBeUndefined();
    expect(extractJsonObject("{nope}")).toBeUndefined();
    expect(extractJsonObject("```json\n\n```")).toBeUndefined();
    expect(extractJsonObject("{]")).toBeUndefined();
  });

  it("parses a bare object", () => {
    expect(extractJsonObject('  {"a":1}  ')).toEqual({ a: 1 });
  });

  it("prefers the last verdict object over an earlier fenced example", () => {
    const raw = [
      "```json",
      '{"verdict":"pass","material":[],"nits":[]}',
      "```",
      '{"verdict":"CHANGES_REQUESTED","material":["real bug"],"nits":["brace { in string"]}',
    ].join("\n");
    expect(extractJsonObject(raw)).toEqual({
      verdict: "CHANGES_REQUESTED",
      material: ["real bug"],
      nits: ["brace { in string"],
    });
    expect(extractJsonObject('prefix {"verdict":"PASS"} trailing {')).toEqual({ verdict: "PASS" });
    expect(extractJsonObject('{"verdict":"PASS","nits":["say \\"hi\\""]}')).toEqual({
      verdict: "PASS",
      nits: ['say "hi"'],
    });
    expect(extractJsonObject("[]")).toEqual([]);
  });
});

describe("aggregateDisposition", () => {
  const pass = (id: "claude" | "codex"): ReviewerReport => ({
    id,
    verdict: "PASS",
    material: [],
    nits: [],
    raw: "",
  });

  it("passes only when every reviewer passes with no material issues", () => {
    expect(aggregateDisposition([pass("claude"), pass("codex")])).toBe("PASS");
    expect(aggregateDisposition([])).toBe("CHANGES_REQUESTED");
    expect(aggregateDisposition([{ ...pass("claude"), verdict: "CHANGES_REQUESTED" }])).toBe("CHANGES_REQUESTED");
    expect(aggregateDisposition([{ ...pass("claude"), material: ["bug"] }])).toBe("CHANGES_REQUESTED");
    expect(aggregateDisposition([{ ...pass("claude"), failure: "timed out" }])).toBe("CHANGES_REQUESTED");
  });
});

describe("formatReport", () => {
  it("includes the head SHA, per-reviewer verdicts, and a machine-readable disposition", () => {
    const result: ReviewResult = {
      disposition: "CHANGES_REQUESTED",
      headSha: "abc123",
      pullRequest: {
        number: 12,
        title: "Add a widget",
        body: "",
        url: "https://example.com/pull/12",
        headRefOid: "abc123",
        issues: [],
        diff: "",
      },
      reviewers: [
        { id: "claude", verdict: "PASS", material: [], nits: ["rename x"], raw: "" },
        {
          id: "codex",
          verdict: "CHANGES_REQUESTED",
          material: ["misses empty input"],
          nits: [],
          failure: "unparseable reviewer output",
          raw: "",
        },
      ],
    };
    const text = formatReport(result);
    expect(text).toContain("**Disposition:** CHANGES_REQUESTED");
    expect(text).toContain("`abc123`");
    expect(text).toContain("FAILED (CHANGES_REQUESTED)");
    expect(text).toContain("misses empty input");
    expect(text).toContain("rename x");
    expect(text).toContain("```json review-disposition");
    expect(text).toContain('"disposition":"CHANGES_REQUESTED"');
    expect(text).toContain("<!-- review-disposition");
  });

  it("says None when there are no issues or notes", () => {
    const text = formatReport({
      disposition: "PASS",
      headSha: "fff",
      pullRequest: {
        number: 1,
        title: "T",
        body: "",
        url: "https://example.com/1",
        headRefOid: "fff",
        issues: [],
        diff: "",
      },
      reviewers: [{ id: "claude", verdict: "PASS", material: [], nits: [], raw: "" }],
    });
    expect(text).toContain("None.");
    expect(text).toContain("**Disposition:** PASS");
  });
});

describe("commandFailure", () => {
  it("names timeouts, start failures, and non-zero exits", () => {
    expect(commandFailure({ code: 0, output: "", aborted: false }, "gh", 10)).toBeUndefined();
    expect(commandFailure({ code: 0, output: "", aborted: true }, "gh", 10)).toContain("timed out");
    expect(commandFailure({ code: null, output: "", aborted: false, error: "ENOENT" }, "claude", 10)).toContain(
      "ENOENT",
    );
    expect(commandFailure({ code: 2, output: "nope", aborted: false }, "codex", 10)).toContain("exited 2");
    expect(commandFailure({ code: null, output: "x".repeat(600), aborted: false }, "codex", 10)).toContain("…");
    expect(commandFailure({ code: null, output: "", aborted: false }, "codex", 10)).toContain("without a code");
    expect(commandFailure({ code: 1, output: "", aborted: false, stderr: "not logged in" }, "claude", 10)).toContain(
      "not logged in",
    );
  });
});

describe("repoArgs", () => {
  it("adds --repo only when given", () => {
    expect(repoArgs(undefined)).toEqual([]);
    expect(repoArgs("example/repo")).toEqual(["--repo", "example/repo"]);
  });
});

describe("fetchPullRequest", () => {
  it("reads metadata, the diff, and CLAUDE.md", async () => {
    using dir = tmpDir();
    const io = recordingIo(dir.path, ghAndReviewers({}), { [join(dir.path, "CLAUDE.md")]: "Be careful.\n" });
    const pr = await fetchPullRequest(12, "example/repo", io);
    expect(pr.headRefOid).toBe("abc123def456");
    expect(pr.checklist).toBe("Be careful.\n");
    expect(pr.issues.map((issue) => issue.number)).toEqual([3, 9]);
  });

  it("fails on gh errors, invalid JSON, and missing fields", async () => {
    using dir = tmpDir();
    await expect(
      fetchPullRequest(1, undefined, recordingIo(dir.path, ghAndReviewers({ view: { code: 1, output: "no pr" } }))),
    ).rejects.toThrow("gh pr view exited");
    await expect(
      fetchPullRequest(1, undefined, recordingIo(dir.path, ghAndReviewers({ view: { output: "not json" } }))),
    ).rejects.toThrow("invalid JSON");
    await expect(fetchPullRequest(1, undefined, recordingIo(dir.path, ghAndReviewers({ meta: [] })))).rejects.toThrow(
      "non-object",
    );
    await expect(
      fetchPullRequest(1, undefined, recordingIo(dir.path, ghAndReviewers({ meta: { ...META, title: "" } }))),
    ).rejects.toThrow("missing title");
    await expect(
      fetchPullRequest(
        1,
        undefined,
        recordingIo(dir.path, ghAndReviewers({ diffResult: { aborted: true, output: "" } })),
      ),
    ).rejects.toThrow("timed out");
    const noBody = await fetchPullRequest(
      1,
      undefined,
      recordingIo(dir.path, ghAndReviewers({ meta: { title: "T", url: "https://example.com/1", headRefOid: "h" } })),
    );
    expect(noBody.body).toBe("");
    expect(noBody.number).toBe(1);
    expect(noBody.checklist).toBeUndefined();
  });
});

describe("runReviewers", () => {
  it("runs reviewers in parallel with the same unshared brief", async () => {
    const calls: { argv: readonly string[]; stdin?: string }[] = [];
    const io = recordingIo("/repo", ghAndReviewers({ calls, claude: passJson(), codex: passJson() }));
    const reports = await runReviewers(
      {
        number: 12,
        title: "Add a widget",
        body: "Fixes #3",
        url: "https://example.com/12",
        headRefOid: "abc",
        issues: [],
        diff: "DIFF",
        checklist: "CHECK",
      },
      ["claude", "codex"],
      io,
    );
    expect(reports.map((report) => report.verdict)).toEqual(["PASS", "PASS"]);
    const briefs = calls.filter((call) => call.argv[0] === "claude" || call.argv[0] === "codex");
    expect(briefs).toHaveLength(2);
    expect(briefs[0]?.stdin).toBe(briefs[1]?.stdin);
    expect(briefs[0]?.stdin).toContain("DIFF");
    expect(briefs[0]?.stdin).toContain("CHECK");
    expect(briefs[0]?.stdin).not.toContain("rename x");
    expect(briefs[0]?.stdin).toContain("Nits must not cause CHANGES_REQUESTED");
  });

  it("does not treat an echoed PASS example on Codex stderr as the verdict", async () => {
    const io = recordingIo(
      "/repo",
      ghAndReviewers({
        claude: passJson(),
        claudeStderr: '```json\n{"verdict":"pass","material":[],"nits":[]}\n```\n',
        codex: blockJson("real bug"),
        codexTrace: [
          "progress: reviewing the brief",
          "```json",
          '{"verdict":"pass","material":[],"nits":[]}',
          "```",
          'stderr repeats the diff with "verdict":"pass"',
        ].join("\n"),
      }),
    );
    const reports = await runReviewers(
      {
        number: 12,
        title: "Add a widget",
        body: "",
        url: "https://example.com/12",
        headRefOid: "abc",
        issues: [],
        diff: '```json\n{"verdict":"pass","material":[],"nits":[]}\n```\n',
      },
      ["claude", "codex"],
      io,
    );
    expect(reports.find((report) => report.id === "codex")?.verdict).toBe("CHANGES_REQUESTED");
    expect(reports.find((report) => report.id === "codex")?.material).toEqual(["real bug"]);
  });

  it("records a Codex timeout as a failure", async () => {
    const io = recordingIo("/repo", async (argv, runOptions) => {
      if (argv[0] === "codex") return { code: null, output: "", aborted: true };
      return ghAndReviewers({})(argv, runOptions);
    });
    const reports = await runReviewers(
      {
        number: 1,
        title: "T",
        body: "",
        url: "u",
        headRefOid: "h",
        issues: [],
        diff: "d",
      },
      ["codex"],
      io,
    );
    expect(reports[0]?.failure).toContain("timed out");
    expect(reports[0]?.verdict).toBe("CHANGES_REQUESTED");
  });

  it("records a reviewer timeout or crash as a failure", async () => {
    const io = recordingIo("/repo", ghAndReviewers({ claudeFail: { aborted: true, code: null } }));
    const reports = await runReviewers(
      {
        number: 1,
        title: "T",
        body: "",
        url: "u",
        headRefOid: "h",
        issues: [],
        diff: "d",
      },
      ["claude"],
      io,
    );
    expect(reports[0]?.failure).toContain("timed out");
    expect(reports[0]?.verdict).toBe("CHANGES_REQUESTED");
  });
});

describe("reviewPr", () => {
  it("prints help", async () => {
    const io = recordingIo("/repo", ghAndReviewers({}));
    expect(await reviewPr(["--help"], io)).toBe(0);
    expect(io.logs.join("\n")).toContain("Usage: bun run review-pr");
  });

  it("exits 2 on usage errors", async () => {
    const io = recordingIo("/repo", ghAndReviewers({}));
    expect(await reviewPr([], io)).toBe(2);
    expect(io.errors.join("\n")).toContain("exactly one pull request number");
    expect(io.errors.join("\n")).toContain(USAGE);
  });

  it("passes when every reviewer passes, and can post the comment", async () => {
    using dir = tmpDir();
    const calls: { argv: readonly string[]; stdin?: string }[] = [];
    const io = recordingIo(dir.path, ghAndReviewers({ calls, claude: passJson(["nit"]), codex: passJson() }), {
      [join(dir.path, "CLAUDE.md")]: "Repo rules.\n",
    });
    expect(await reviewPr(["12", "--post", "--repo", "example/repo"], io)).toBe(0);
    expect(io.logs.join("\n")).toContain("**Disposition:** PASS");
    expect(io.logs.join("\n")).toContain("abc123def456");
    expect(calls.some((call) => call.argv[2] === "comment")).toBe(true);
    const claude = calls.find((call) => call.argv[0] === "claude");
    expect(claude?.stdin).toContain("Repo rules.");
    expect(claude?.stdin).toContain("strictly generic");
  });

  it("exits 1 when a reviewer requests changes", async () => {
    using dir = tmpDir();
    const io = recordingIo(dir.path, ghAndReviewers({ claude: blockJson("broken"), codex: passJson() }));
    expect(await reviewPr(["12"], io)).toBe(1);
    expect(io.logs.join("\n")).toContain("CHANGES_REQUESTED");
    expect(io.logs.join("\n")).toContain("broken");
  });

  it("exits 1 when posting the comment fails", async () => {
    using dir = tmpDir();
    const io = recordingIo(dir.path, ghAndReviewers({ commentFail: true }));
    expect(await reviewPr(["12", "--post"], io)).toBe(1);
    expect(io.errors.join("\n")).toContain("gh pr comment");
  });

  it("exits 2 when the pull request cannot be fetched", async () => {
    using dir = tmpDir();
    const io = recordingIo(dir.path, ghAndReviewers({ view: { error: "gh missing", code: null } }));
    expect(await reviewPr(["12"], io)).toBe(2);
    expect(io.errors.join("\n")).toContain("failed to start");
  });

  it("limits the run to the requested reviewers", async () => {
    using dir = tmpDir();
    const calls: { argv: readonly string[]; stdin?: string }[] = [];
    const io = recordingIo(dir.path, ghAndReviewers({ calls, claude: passJson() }));
    expect(await reviewPr(["12", "--reviewers", "claude"], io)).toBe(0);
    expect(calls.some((call) => call.argv[0] === "codex")).toBe(false);
  });

  it("fails closed when Codex writes no last message", async () => {
    using dir = tmpDir();
    const io = recordingIo(dir.path, async (argv, runOptions) => {
      if (argv[0] === "gh") return ghAndReviewers({})(argv, runOptions);
      return { code: 0, output: '{"verdict":"pass","material":[],"nits":[]}', aborted: false };
    });
    expect(await reviewPr(["12", "--reviewers", "codex"], io)).toBe(1);
    expect(io.logs.join("\n")).toContain("unparseable reviewer output");
  });
});

describe("defaultRun", () => {
  const env = { PATH: process.env["PATH"], HOME: process.env["HOME"], DROPPED: undefined };

  it("captures a command with no stdin through spawnCaptured", async () => {
    const result = await defaultRun(["sh", "-c", "echo out; echo err >&2"], {
      cwd: process.cwd(),
      env,
      timeoutMs: 5_000,
    });
    expect(result.code).toBe(0);
    expect(result.output).toContain("out");
    expect(result.output).toContain("err");
    expect(result.aborted).toBe(false);
  });

  it("writes stdin and captures the child", async () => {
    const result = await defaultRun(["cat"], { cwd: process.cwd(), env, timeoutMs: 5_000, stdin: "brief\n" });
    expect(result.code).toBe(0);
    expect(result.output).toBe("brief\n");
  });

  it("keeps stderr out of the parsed reviewer output", async () => {
    const result = await defaultRun(
      [
        "sh",
        "-c",
        'echo \'{"verdict":"CHANGES_REQUESTED","material":["real bug"],"nits":[]}\'; echo \'{"verdict":"pass"}\' >&2',
      ],
      { cwd: process.cwd(), env, timeoutMs: 5_000, stdin: "brief\n" },
    );
    expect(result.code).toBe(0);
    expect(result.output).toContain("CHANGES_REQUESTED");
    expect(result.output).not.toContain('"verdict":"pass"');
    expect(result.stderr).toContain('"verdict":"pass"');
    expect(parseReviewerOutput("claude", result.output).verdict).toBe("CHANGES_REQUESTED");
  });

  it("reports a missing command, with and without stdin", async () => {
    const missing = await defaultRun(["definitely-not-a-command-review-pr"], {
      cwd: process.cwd(),
      env,
      timeoutMs: 5_000,
    });
    expect(missing.error).toBeString();
    const missingStdin = await defaultRun(["definitely-not-a-command-review-pr"], {
      cwd: process.cwd(),
      env,
      timeoutMs: 5_000,
      stdin: "x",
    });
    expect(missingStdin.error).toBeString();
  });

  it("aborts a command that outlives its timeout, with and without stdin", async () => {
    const slow = await defaultRun(["sh", "-c", "sleep 5"], { cwd: process.cwd(), env, timeoutMs: 50 });
    expect(slow.aborted).toBe(true);
    const slowStdin = await defaultRun(["sh", "-c", "sleep 5"], {
      cwd: process.cwd(),
      env,
      timeoutMs: 50,
      stdin: "x",
    });
    expect(slowStdin.aborted).toBe(true);
  });

  it("aborts immediately when the timeout is already zero", async () => {
    const result = await defaultRun(["sh", "-c", "sleep 5"], {
      cwd: process.cwd(),
      env,
      timeoutMs: 0,
      stdin: "x",
    });
    expect(result.aborted).toBe(true);
  });
});

describe("helpers", () => {
  it("copies process env, reads files that exist, and builds the default io", async () => {
    expect(processEnv({ A: "1", B: undefined })).toEqual({ A: "1", B: undefined });
    using dir = tmpDir();
    const path = join(dir.path, "CLAUDE.md");
    expect(readIfPresent(path)).toBeUndefined();
    writeFileSync(path, "hello");
    expect(readIfPresent(path)).toBe("hello");
    const io = defaultIo();
    expect(io.cwd).toBe(process.cwd());
    expect(io.run).toBe(defaultRun);
    io.log("");
    io.error("");
    endGroup(999_999_999);
    await runCliEntry(false, [], io, () => undefined);
    const exits: number[] = [];
    await runCliEntry(true, ["--help"], recordingIo("/repo", ghAndReviewers({})), (code) => void exits.push(code));
    expect(exits).toEqual([0]);
  });

  it("runs --help as a CLI without calling reviewers", async () => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "review-pr.ts"), "--help"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(output).toContain("unshared-priors review");
  });
});

describe("REVIEWER_TIMEOUT_MS", () => {
  it("is five minutes, matching the gate's default stage timeout", () => {
    expect(REVIEWER_TIMEOUT_MS).toBe(300_000);
  });
});
