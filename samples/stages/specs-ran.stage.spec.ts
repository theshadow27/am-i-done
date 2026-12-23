import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { StageOptions } from "am-i-done";
import { tmpDir } from "am-i-done/tmp";

import specsRan from "./specs-ran.stage.js";

const PASSING = 'import { expect, test } from "bun:test";\ntest("adds", () => expect(1 + 1).toBe(2));\n';

function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

type Outcome = { success: boolean; error?: string; output?: string };

const run = (root: string, extra: Partial<StageOptions> = {}) =>
  specsRan.command({
    root,
    args: [],
    env: process.env,
    signal: new AbortController().signal,
    ...extra,
  } as StageOptions) as Promise<Outcome>;

describe("specs-ran stage", () => {
  it("passes when every spec file registered a test, in every naming style", async () => {
    using dir = tmpDir();
    write(dir.path, {
      "a.test.ts": PASSING,
      "sub/b_test.ts": PASSING,
      "sub/c.spec.mjs": PASSING,
      "sub/d_spec.js": PASSING,
      "skipped.test.ts": 'import { test } from "bun:test";\ntest.skip("later", () => {});\n',
      "weird&name.test.ts": PASSING,
    });
    const result = await run(dir.path);
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
  });

  it("fails on files that registered nothing while bun test exits 0", async () => {
    using dir = tmpDir();
    write(dir.path, {
      "ok.test.ts": PASSING,
      "empty.test.ts": "",
      "commented.spec.ts": '// import { test } from "bun:test";\n// test("x", () => {});\n',
      "only-describe.test.ts": 'import { describe } from "bun:test";\ndescribe("group", () => {});\n',
      "sub/quiet_spec.js": "export {};\n",
      "Upper.Test.ts": "",
    });
    const result = await run(dir.path);
    expect(result.success).toBe(false);
    expect(result.error).toBe(
      [
        "5 spec file(s) registered no tests:",
        "  Upper.Test.ts",
        "  commented.spec.ts",
        "  empty.test.ts",
        "  only-describe.test.ts",
        "  sub/quiet_spec.js",
      ].join("\n"),
    );
  });

  it("fails when no file registered anything, which leaves no report at all", async () => {
    using dir = tmpDir();
    write(dir.path, { "empty.test.ts": "" });
    const result = await run(dir.path);
    expect(result).toMatchObject({ success: false, error: "1 spec file(s) registered no tests:\n  empty.test.ts" });
  });

  it("ignores node_modules, dot directories and files Bun does not treat as specs", async () => {
    using dir = tmpDir();
    write(dir.path, {
      "ok.test.ts": PASSING,
      "node_modules/pkg/x.test.ts": "",
      ".hidden/y.test.ts": "",
      "notes.test.md": "",
      "helpers.ts": "",
      "test.ts": "",
    });
    expect((await run(dir.path)).success).toBe(true);
  });

  it("judges a coloured run the same", async () => {
    using dir = tmpDir();
    write(dir.path, { "ok.test.ts": PASSING, "empty.test.ts": "" });
    const result = await run(dir.path, { env: { ...process.env, FORCE_COLOR: "1" } });
    expect(result.output).toContain("\u001b[");
    expect(result.error).toBe("1 spec file(s) registered no tests:\n  empty.test.ts");
  });

  it("leaves a failing run to bun's own exit code", async () => {
    using dir = tmpDir();
    write(dir.path, {
      "bad.test.ts": 'import { expect, test } from "bun:test";\ntest("no", () => expect(1).toBe(2));\n',
    });
    const result = await run(dir.path);
    expect(result).toMatchObject({ success: false, error: "exit code 1" });
    // Bun marks a failure `(fail)`, or `✗` where colour is on.
    expect(Bun.stripANSI(result.output ?? "")).toMatch(/^(?:\(fail\)|✗) no\b/m);
  });

  it("does not judge a run that had arguments of its own", async () => {
    using dir = tmpDir();
    write(dir.path, { "ok.test.ts": PASSING, "empty.test.ts": "" });
    const result = await run(dir.path, { args: ["ok"] });
    expect(result.success).toBe(true);
    expect(result.output).toContain("specs-ran: skipped");
  });

  it("follows root and pathIgnorePatterns from bunfig.toml", async () => {
    using dir = tmpDir();
    write(dir.path, {
      "bunfig.toml": '[test]\nroot = "src"\npathIgnorePatterns = ["src/legacy/**"]\n',
      "src/ok.test.ts": PASSING,
      "src/legacy/old.test.ts": "",
      "outside.test.ts": "",
    });
    expect((await run(dir.path)).success).toBe(true);
    write(dir.path, { "src/quiet.test.ts": "" });
    expect((await run(dir.path)).error).toBe("1 spec file(s) registered no tests:\n  src/quiet.test.ts");
  });

  it("scans everything when bunfig.toml has no [test] settings", async () => {
    using dir = tmpDir();
    write(dir.path, { "bunfig.toml": "[install]\nexact = true\n", "ok.test.ts": PASSING, "empty.test.ts": "" });
    expect((await run(dir.path)).error).toBe("1 spec file(s) registered no tests:\n  empty.test.ts");
  });

  it("fails clearly on a bunfig.toml it cannot read", async () => {
    using dir = tmpDir();
    write(dir.path, { "bunfig.toml": "[test\n" });
    const result = await run(dir.path);
    expect(result.success).toBe(false);
    expect(result.error).toContain("bunfig.toml does not parse");
  });

  it("reports bun itself being missing", async () => {
    using dir = tmpDir();
    write(dir.path, { "ok.test.ts": PASSING });
    const result = await run(dir.path, { env: { PATH: "" } });
    expect(result.success).toBe(false);
    expect(result.error).toBeString();
  });
});
