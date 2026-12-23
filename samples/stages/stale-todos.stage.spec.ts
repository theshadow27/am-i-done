import { describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { StageOptions } from "am-i-done";
import { tmpDir } from "am-i-done/tmp";

import stage from "./stale-todos.stage.js";

// Assembled so this spec is not itself a reference when a project scans its own tree.
const todo = (n: number) => `// TODO(${"#"}${n}): later`;
const waiver = (n: number) => `// doing-it-wrong-ignore some-rule: reason (${"#"}${n}) and (${"#"}${n + 1})`;

// Prints a canned reply: answers.json holds one stdout per call of `gh api`, the last one repeating.
const FAKE_GH = `#!/bin/sh
dir="$FAKE_GH_DIR"
if [ "$1" = repo ]; then echo '{"nameWithOwner":"example/app"}'; exit 0; fi
n=$(cat "$dir/calls" 2>/dev/null || echo 0)
n=$((n + 1))
echo $n > "$dir/calls"
f="$dir/reply$n"
[ -f "$f" ] || f="$dir/reply-last"
cat "$f"
echo "$@" > "$dir/args"
exit 1
`;

function setup(replies: string[]) {
  const dir = tmpDir();
  const bin = join(dir.path, "bin");
  const state = join(dir.path, "state");
  const work = join(dir.path, "work");
  for (const d of [bin, state, work]) mkdirSync(d);
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  for (const [i, reply] of replies.entries()) writeFileSync(join(state, `reply${i + 1}`), reply);
  writeFileSync(join(state, "reply-last"), replies.at(-1) ?? "");
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  env["PATH"] = `${bin}:${process.env["PATH"]}`;
  env["FAKE_GH_DIR"] = state;
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: work, env });
  git("init", "-q");
  const files = (content: Record<string, string>) => {
    for (const [name, text] of Object.entries(content)) {
      mkdirSync(dirname(join(work, name)), { recursive: true });
      writeFileSync(join(work, name), text);
    }
    git("add", "-A");
  };
  const calls = () => Number(readFileSync(join(state, "calls"), "utf8"));
  const query = () => readFileSync(join(state, "args"), "utf8");
  return {
    [Symbol.dispose]: () => dir[Symbol.dispose](),
    files,
    git,
    calls,
    query,
    env,
    run: () => stage.command({ root: work, env } as unknown as StageOptions),
  };
}

const answer = (states: Record<string, string | null>) =>
  JSON.stringify({
    data: { repository: Object.fromEntries(Object.entries(states).map(([k, v]) => [k, v && { state: v }])) },
  });

describe("stale-todos", () => {
  it("is a CI-only stage", () => {
    expect(stage).toMatchObject({ sh: false, ai: false });
  });

  it("passes without calling GitHub when nothing cites an issue", async () => {
    using t = setup([]);
    t.files({
      "a.ts": `const s = "TODO(${"#"}1)"; // TODO later\n`,
      "b.ts": "export {};\n",
      // A rule fixture's example comment is not a real citation.
      "rules/fixtures/r__x.ts.fixture": `// TODO(${"#"}9) example\n`,
    });
    expect(await t.run()).toEqual({ success: true });
  });

  it("reads the comments however git is configured to print them", async () => {
    using t = setup([answer({ i1: "CLOSED" })]);
    t.files({ "é.ts": `/**\n * TODO(${"#"}1): later\n */\n` });
    for (const key of ["grep.column", "core.quotePath"]) t.git("config", key, "true");
    t.git("config", "color.ui", "always");
    expect(await t.run()).toMatchObject({ success: false, output: "é.ts:2: #1 is closed" });
  });

  it("asks once for every cited issue and passes when all are open", async () => {
    using t = setup([answer({ i1: "OPEN", i2: "OPEN", i3: "OPEN" })]);
    t.files({ "a.ts": `${todo(1)}\n`, "b.ts": `x();\n${waiver(2)}\n` });
    expect(await t.run()).toEqual({ success: true });
    expect(t.calls()).toBe(1);
    expect(t.query()).toContain('repository(owner: "example", name: "app")');
    expect(t.query()).toContain("i1: issueOrPullRequest(number: 1)");
    expect(t.query()).toContain("... on PullRequest { state }");
  });

  it("reports closed and missing issues with their locations", async () => {
    using t = setup([answer({ i5: "CLOSED", i6: "OPEN", i7: null })]);
    t.files({ "a.ts": `x();\n${todo(5)}\n`, "b.ts": `${waiver(6)}\n${todo(7)}\n` });
    const result = await t.run();
    expect(result).toMatchObject({
      success: false,
      output: "a.ts:2: #5 is closed\nb.ts:1: #7 is not found\nb.ts:2: #7 is not found",
    });
  });

  it("does not follow a reference to another repository", async () => {
    using t = setup([answer({ i3: "OPEN" })]);
    t.files({ "a.ts": "// doing-it-wrong-ignore some-rule: see (example/other" + "#12) and (" + "#3)\n" });
    expect(await t.run()).toEqual({ success: true });
    expect(t.query()).not.toContain("i12");
  });

  it("looks pull requests up too, and calls a merged one not open", async () => {
    using t = setup([answer({ i8: "MERGED", i9: "OPEN" })]);
    t.files({ "a.ts": `${todo(8)}\n${todo(9)}\n` });
    expect(await t.run()).toMatchObject({ success: false, output: "a.ts:1: #8 is merged" });
  });

  it("fails instead of passing when git cannot list the files", async () => {
    using t = setup([]);
    using elsewhere = tmpDir();
    const result = await stage.command({ root: elsewhere.path, env: t.env } as unknown as StageOptions);
    expect(result).toMatchObject({ success: false });
    expect((result as { error: string }).error).toContain("git grep failed");
  });

  it("retries a call that fails or is not JSON", async () => {
    using t = setup(["boom", answer({ i1: "OPEN" })]);
    t.files({ "a.ts": `${todo(1)}\n` });
    expect(await t.run()).toEqual({ success: true });
    expect(t.calls()).toBe(2);
  });

  it("gives up after three attempts", async () => {
    using t = setup(['{"errors":[]}']);
    t.files({ "a.ts": `${todo(1)}\n` });
    await expect(t.run()).rejects.toThrow("no answer after 3 attempts");
    expect(t.calls()).toBe(3);
  });
});
