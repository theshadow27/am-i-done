import { describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";

import { describeThrown, resultOf, runStageCall, stageArgv, type StageCall } from "./stage-process.js";
import { recordingLogger } from "./testing.js";
import { tmpDir } from "./tmp.js";

const call = (dir: { join(p: string): string }, over: Partial<StageCall> = {}): StageCall => ({
  module: dir.join("s.stage.ts"),
  id: "s",
  args: ["a"],
  root: "/r",
  context: "ai",
  mode: "pre-push",
  verbose: true,
  result: dir.join("result.json"),
  ...over,
});

describe("runStageCall", () => {
  it("calls the module's stage with the options it was given and writes the result", async () => {
    using dir = tmpDir();
    writeFileSync(
      dir.join("s.stage.ts"),
      `export default { id: "s", failOnOutput: [{ pattern: /x/, why: "y" }], command: async (o) => {
        o.logger.info(o.args, o.root, o.context, o.mode, o.verbose, o.failOnOutput.length, o.signal.aborted);
        return { success: true, output: "out" };
      } };`,
    );
    const log = recordingLogger();
    await runStageCall(JSON.stringify(call(dir)), log);
    expect(log.lines).toEqual(["info a /r ai pre-push true 1 false"]);
    expect(JSON.parse(readFileSync(dir.join("result.json"), "utf8"))).toEqual({ success: true, output: "out" });
  });

  it("turns a throw, even a synchronous one, into a failed result", async () => {
    using dir = tmpDir();
    writeFileSync(dir.join("s.stage.ts"), `export default { id: "s", command: () => { throw new Error("no"); } };`);
    await runStageCall(JSON.stringify(call(dir)));
    expect(JSON.parse(readFileSync(dir.join("result.json"), "utf8"))).toEqual({ success: false, error: "no" });
  });

  it("fails a stage that returns nothing", async () => {
    using dir = tmpDir();
    writeFileSync(dir.join("s.stage.ts"), `export default { id: "s", command: async () => {} };`);
    await runStageCall(JSON.stringify(call(dir)));
    expect(JSON.parse(readFileSync(dir.join("result.json"), "utf8"))).toEqual({
      success: false,
      error: "returned undefined: return true, false, or { success }",
    });
  });

  it("refuses a module that does not export that function stage", async () => {
    using dir = tmpDir();
    writeFileSync(dir.join("s.stage.ts"), `export default { id: "s", command: "true" };`);
    await expect(runStageCall(JSON.stringify(call(dir)))).rejects.toThrow('does not export the function stage "s"');
    await expect(runStageCall(JSON.stringify(call(dir, { id: "t" })))).rejects.toThrow('function stage "t"');
  });

  it("gives the stage the runner's env, not one rebuilt from .env", async () => {
    using dir = tmpDir();
    writeFileSync(dir.join(".env"), "NODE_ENV=development\nFROM_DOTENV=1\n");
    writeFileSync(
      dir.join("s.stage.ts"),
      `export default { id: "s", command: (o) => ({ success: true, output: JSON.stringify([o.env.NODE_ENV, o.env.FROM_DOTENV]) }) };`,
    );
    const { NODE_ENV: _, FROM_DOTENV: __, ...env } = process.env;
    const child = Bun.spawnSync(stageArgv(call(dir)), { cwd: dir.join("."), env, stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode).toBe(0);
    const result = JSON.parse(readFileSync(dir.join("result.json"), "utf8")) as { output: string };
    expect(JSON.parse(result.output)).toEqual([null, null]);
  });

  it("is what stageArgv runs", () => {
    using dir = tmpDir();
    const argv = stageArgv(call(dir));
    expect(argv.slice(0, 3)).toEqual([process.execPath, "--no-env-file", `${import.meta.dir}/stage-process.ts`]);
    expect(JSON.parse(argv[3] as string)).toEqual(call(dir));
  });
});

describe("resultOf / describeThrown", () => {
  it("accepts a boolean or a result, and fails anything else", () => {
    expect(resultOf(true)).toEqual({ success: true });
    expect(resultOf(false)).toEqual({ success: false });
    expect(resultOf({ success: false, error: "e" })).toEqual({ success: false, error: "e" });
    for (const value of [undefined, null, 1, { ok: true }])
      expect(resultOf(value)).toMatchObject({ success: false, error: expect.stringContaining("return true, false") });
  });

  it("prefers a subprocess error's output, then the message, then the name", () => {
    const shell = Object.assign(new Error("exit 1"), { stderr: Buffer.from(""), stdout: Buffer.from("out\n") });
    expect(describeThrown(shell)).toBe("exit 1\nout");
    expect(describeThrown(Object.assign(new Error("m"), { stderr: "err" }))).toBe("m\nerr");
    expect(describeThrown(new Error("plain"))).toBe("plain");
    expect(describeThrown(new TypeError(""))).toBe("TypeError");
    expect(describeThrown("text")).toBe("text");
  });
});
