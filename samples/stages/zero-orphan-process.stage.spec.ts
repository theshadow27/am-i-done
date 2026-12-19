import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";

import type { StageOptions } from "am-i-done";
import { tmpDir } from "am-i-done/tmp";

import zeroOrphanProcess from "./zero-orphan-process.stage.js";

type Outcome = { success: boolean; error?: string; output?: string };

const run = (root: string, extra: Partial<StageOptions> = {}) =>
  zeroOrphanProcess.command({
    root,
    args: [],
    env: process.env,
    signal: new AbortController().signal,
    ...extra,
  } as StageOptions) as Promise<Outcome>;

/** A direct child never stopped, and a sleep a shell backgrounded and abandoned. The stage's spawn ends both. */
const LEAVES_CHILD = `import { test } from "bun:test";
test("starts a child and forgets it", () => {
  Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
});
`;

const LEAVES_BACKGROUND_PROCESS = `import { expect, test } from "bun:test";
test("starts a background process", async () => {
  const shell = Bun.spawn(["sh", "-c", "sleep 30 </dev/null >/dev/null 2>&1 &"]);
  expect(await shell.exited).toBe(0);
});
`;

const PASSING = 'import { expect, test } from "bun:test";\ntest("adds", () => expect(1 + 1).toBe(2));\n';
const FAILING = 'import { expect, test } from "bun:test";\ntest("no", () => expect(1).toBe(2));\n';

describe("zero-orphan-process stage", () => {
  it("passes a suite that leaves nothing behind", async () => {
    using dir = tmpDir();
    writeFileSync(dir.join("ok.test.ts"), PASSING);
    const result = await run(dir.path);
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
  });

  it.each([
    ["a child it never stopped", LEAVES_CHILD],
    ["a process a shell backgrounded", LEAVES_BACKGROUND_PROCESS],
  ])("fails, and says what to look for, when a spec leaves %s running", async (_, spec) => {
    using dir = tmpDir();
    writeFileSync(dir.join("leak.test.ts"), spec);
    const result = await run(dir.path);
    expect(result.success).toBe(false);
    expect(result.error).toContain("still running when bun test exited");
    expect(result.error).toContain("server that is never closed");
  });

  it("reports a failing suite and a leak together", async () => {
    using dir = tmpDir();
    writeFileSync(dir.join("leak.test.ts"), LEAVES_BACKGROUND_PROCESS);
    writeFileSync(dir.join("bad.test.ts"), FAILING);
    const result = await run(dir.path);
    expect(result.success).toBe(false);
    expect(result.error).toStartWith("exit code 1; processes started by the specs");
  });

  it("reports a plain test failure without a leak note", async () => {
    using dir = tmpDir();
    writeFileSync(dir.join("bad.test.ts"), FAILING);
    expect(await run(dir.path)).toMatchObject({ success: false, error: "exit code 1" });
  });

  it("passes its arguments on to bun test", async () => {
    using dir = tmpDir();
    writeFileSync(dir.join("bad.test.ts"), FAILING);
    writeFileSync(dir.join("ok.test.ts"), PASSING);
    expect((await run(dir.path, { args: ["ok.test"] })).success).toBe(true);
  });

  it("reports bun itself being missing", async () => {
    using dir = tmpDir();
    const result = await run(dir.path, { env: { PATH: "" } });
    expect(result.success).toBe(false);
    expect(result.error).toBeString();
  });
});
