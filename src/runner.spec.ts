import { describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { PLAIN } from "./log.js";
import { applyFilter, argvOf, type PlannedStage, type RunOptions, runStages } from "./runner.js";
import { processGone, recordingLogger } from "./testing.js";
import { tmpDir } from "./tmp.js";
import type { Stage, StageOptions } from "./types.js";

/**
 * Nearly every spec here starts a process or two, and that is the slow part: with enough other gates
 * on the machine, one `sh -c "exit 1"` took three seconds. A spec that hits the limit also harms
 * the next one: its run goes on, and ends every process group there is when it finishes.
 */
setDefaultTimeout(30_000);

/** A duration as the log prints it, whatever the host's load made it: `12ms`, `3s`, `1m 5s`. */
const TIME = /\((?:\d+m )?\d+m?s\)/;

function setup(over: Partial<RunOptions> = {}) {
  const log = recordingLogger();
  const progress: string[] = [];
  const options: RunOptions = {
    root: process.cwd(),
    mode: "default",
    context: "sh",
    env: { PATH: process.env["PATH"] },
    verbose: false,
    failFast: true,
    cores: 1,
    rerun: "diagnose",
    stageTimeoutMs: 0,
    deadlineMs: 0,
    log,
    progress: (line) => void progress.push(line),
    style: PLAIN,
    today: "2026-06-15",
    invocation: "bun run am-i-done",
    ...over,
  };
  return { options, log, progress };
}

/** A serial plan: each stage depends on the one before it. */
const chain = (...stages: Stage[]): PlannedStage[] =>
  stages.map((stage, i) => ({ stage, deps: i === 0 ? [] : [i - 1] }));
const sh = (id: string, script: string, over: Partial<Stage> = {}): Stage => ({
  id,
  description: `${id} stage`,
  command: ["sh", "-c", script],
  ...over,
});

/** A command that fails the first time it runs in `dir` and passes after. */
const flaky = (dir: string) => `test -f ${join(dir, "ran")} || { touch ${join(dir, "ran")}; exit 1; }`;

describe("runStages", () => {
  it("runs every stage and reports success", async () => {
    const { options, log, progress } = setup();
    const report = await runStages(chain(sh("one", "echo hi"), { ...sh("two", "true"), command: "true" }), options);
    expect(report.success).toBe(true);
    expect(report.timedOut).toBe(false);
    expect(report.outcomes.map((o) => [o.id, o.status])).toEqual([
      ["one", "pass"],
      ["two", "pass"],
    ]);
    expect(progress[0]?.replace(TIME, "(t)")).toBe("[1/2] ✓ one (t)");
    expect(progress.at(-1)).toMatch(/^✅ Done/);
    expect(log.text()).toContain("info   $ sh -c echo hi");
    expect(log.text()).not.toContain("info hi");
  });

  it("shows a passing stage's output under --verbose", async () => {
    const { options, log } = setup({ verbose: true });
    await runStages(chain(sh("one", "echo hi")), options);
    expect(log.lines).toContain("info hi");
  });

  it("names a failure, its output, its failure lines, the fix and the rerun command", async () => {
    const { options, log } = setup({ rerun: "off" });
    const stage = sh("lint", "echo '(fail) a test'; echo 'error: broken' >&2; exit 2", { onFailure: "run the fixer" });
    const report = await runStages(chain(stage, sh("after", "true")), options);
    expect(report.success).toBe(false);
    expect(report.outcomes.map((o) => o.status)).toEqual(["fail", "blocked"]);
    expect(report.outcomes[0]?.reason).toBe("exit code 2");
    const text = log.text();
    expect(text).toContain("error   ✗ lint failed");
    expect(text).toContain("── failure lines ──");
    expect(text).toContain("error   (fail) a test");
    expect(text).toContain("error   → run the fixer");
    expect(text).toContain("bun run am-i-done --only lint");
    expect(text).toMatch(/host load [\d.]+ on \d+ cores/);
    expect(text).toContain("· after");
    expect(text).toContain("❌ Not done: lint");
  });

  it("caps the repeated failure lines", async () => {
    const { options, log } = setup({ rerun: "off" });
    await runStages(chain(sh("t", "for i in $(seq 40); do echo '(fail) x'; done; exit 1")), options);
    expect(log.text()).toContain("… and 10 more");
  });

  it("says when a signal ended the command", async () => {
    const { options } = setup({ rerun: "off" });
    const report = await runStages(chain(sh("t", "kill -9 $$")), options);
    expect(report.outcomes[0]?.reason).toBe("killed by SIGKILL");
  });

  it("says when the command cannot start, and does not run it again", async () => {
    const { options, log } = setup();
    const report = await runStages(chain({ id: "x", description: "x", command: "no-such-binary-am-i-done" }), options);
    expect(report.outcomes[0]?.reason).toStartWith("could not start");
    expect(log.text()).not.toContain("second time");
  });

  describe("rerun policy", () => {
    it("diagnose: runs a failure again, reports it does not repeat, and still fails", async () => {
      using dir = tmpDir();
      const { options } = setup();
      const report = await runStages(chain(sh("t", flaky(dir.path))), options);
      expect(report.outcomes[0]?.status).toBe("fail");
      expect(report.outcomes[0]?.warnings).toEqual([
        "t failed, then passed when run again: the failure is not deterministic",
      ]);
    });

    it("diagnose: reports a failure that repeats", async () => {
      const { options } = setup();
      const report = await runStages(chain(sh("t", "exit 1")), options);
      expect(report.outcomes[0]?.warnings).toEqual(["t failed again when run a second time"]);
    });

    it("diagnose: never runs a failure again in CI", async () => {
      const { options } = setup({ context: "ci" });
      const report = await runStages(chain(sh("t", "exit 1")), options);
      expect(report.outcomes[0]?.warnings).toEqual([]);
    });

    it("pass: a failure that does not repeat passes, with a warning, even in CI", async () => {
      using dir = tmpDir();
      const { options } = setup({ rerun: "pass", context: "ci" });
      const report = await runStages(chain(sh("t", flaky(dir.path))), options);
      expect(report.success).toBe(true);
      expect(report.outcomes[0]?.warnings).toHaveLength(1);
    });

    it("off: fails at once", async () => {
      using dir = tmpDir();
      const { options } = setup({ rerun: "off" });
      const report = await runStages(chain(sh("t", flaky(dir.path))), options);
      expect(report.outcomes[0]).toMatchObject({ status: "fail", warnings: [] });
    });
  });

  it("warnUntil: a failure before the date warns and passes; on the date it blocks", async () => {
    const { options, log } = setup({ rerun: "off" });
    const warnUntil = (date: string) => ({ warnUntil: { date, reason: "lands with #4" } });
    const early = await runStages(chain(sh("t", "exit 1", warnUntil("2026-07-01"))), options);
    expect(early.success).toBe(true);
    expect(early.outcomes[0]?.status).toBe("warn");
    expect(log.text()).toContain("t failed, but does not block until 2026-07-01: lands with #4");
    const due = await runStages(chain(sh("t", "exit 1", warnUntil("2026-06-15"))), options);
    expect(due.outcomes[0]?.status).toBe("fail");
  });

  it("failOnOutput: fails a clean exit that printed a forbidden line, without a rerun", async () => {
    const { options, log } = setup();
    const stage = sh("t", "echo 'not wrapped in act(...)'", {
      failOnOutput: [{ pattern: /not wrapped in act/, why: "wrap it" }],
    });
    const report = await runStages(chain(stage), options);
    expect(report.outcomes[0]?.status).toBe("fail");
    expect(report.outcomes[0]?.reason).toContain("→ wrap it");
    expect(log.text()).not.toContain("second time");
    const clean = await runStages(chain({ ...stage, command: ["true"] }), options);
    expect(clean.success).toBe(true);
  });

  it("ends a stage at its own timeout and does not run it again", async () => {
    const { options } = setup({ stageTimeoutMs: 60_000 });
    const report = await runStages(chain(sh("t", "sleep 30", { timeoutMs: 150 })), options);
    expect(report.outcomes[0]).toMatchObject({ status: "fail", reason: "timed out after 150ms", warnings: [] });
    expect(report.timedOut).toBe(false);
  });

  it("ends everything at the run's deadline", async () => {
    const { options, log } = setup({ deadlineMs: 150, stageTimeoutMs: 60_000 });
    const report = await runStages(chain(sh("t", "sleep 30")), options);
    expect(report.timedOut).toBe(true);
    expect(report.outcomes[0]?.reason).toBe("the run's 150ms deadline passed");
    expect(log.text()).toContain("❌ Not done: the run hit its deadline");
  });

  it("ends everything when interrupted", async () => {
    using dir = tmpDir();
    const interrupt = new AbortController();
    const { options } = setup({ interrupt: interrupt.signal });
    let ended = false;
    const running = runStages(chain(sh("t", `: > ${dir.join("started")}; exec sleep 30`)), options).finally(
      () => (ended = true),
    );
    while (!existsSync(dir.join("started")) && !ended) await Bun.sleep(10);
    interrupt.abort();
    const report = await running;
    expect(report.outcomes[0]?.reason).toBe("interrupted");
    expect(report.timedOut).toBe(false);
  });

  describe("function stages", () => {
    /** A planned function stage: `body` is the function's, written to a module of its own in `dir`. */
    const fn = (dir: string, id: string, body: string, over: Partial<Stage> = {}): PlannedStage => {
      const module = join(dir, `${id}.stage.ts`);
      writeFileSync(
        module,
        `export default { id: "${id}", description: "${id}", command: async (o) => { ${body} } };\n`,
      );
      return { stage: { id, description: id, command: async () => true, ...over }, deps: [], module };
    };

    // What counts as a result is stage-process.spec.ts's to check, with no process for each case.
    it("reports the result each stage's process wrote, and without failFast goes on after a failure", async () => {
      using dir = tmpDir();
      const { options, log } = setup({ failFast: false, rerun: "off" });
      const plan = [
        fn(dir.path, "bad", 'return { success: false, error: "it broke", output: "said" };'),
        fn(dir.path, "ok", 'return { success: true, warnings: ["mind this"] };'),
      ];
      const report = await runStages(plan, options);
      expect(report.outcomes.map((o) => [o.id, o.status, o.reason, o.warnings])).toEqual([
        ["bad", "fail", "it broke", []],
        ["ok", "pass", undefined, ["mind this"]],
      ]);
      expect(log.lines).toContain("info said");
    });

    it("gets the options the runner chose, and shows its log only when it fails or under --verbose", async () => {
      using dir = tmpDir();
      const body = (ok: boolean) =>
        `o.logger.info("inside", o.args.join(), o.context, o.mode, o.env.STAGE_ENV, o.root, o.failOnOutput.length); return ${ok};`;
      const stage = { args: ["x"], env: { STAGE_ENV: "e" } };
      const quiet = setup({ rerun: "off", root: dir.path });
      await runStages(chain(fn(dir.path, "a", body(true), stage).stage), quiet.options);
      expect(quiet.log.text()).not.toContain("inside");
      const failing = fn(dir.path, "b", body(false), stage);
      await runStages([failing], quiet.options);
      expect(quiet.log.text()).toContain(`inside x sh default e ${dir.path} 0`);
      const loud = setup({ verbose: true, root: dir.path });
      await runStages([fn(dir.path, "c", body(true), stage)], loud.options);
      expect(loud.log.text()).toContain("inside x");
    });

    it("ends a stage that blocks past its timeout, and everything it started", async () => {
      using dir = tmpDir();
      const { options } = setup();
      const spin = fn(
        dir.path,
        "spin",
        `Bun.spawn(["sh", "-c", 'echo "$$" > ${dir.join("child")}; exec sleep 30']); const end = Date.now() + 30_000; while (Date.now() < end) {}`,
        { timeoutMs: 1000 },
      );
      // The time limit passes when the spec says so: once the child runs, however long that takes.
      const limit = new AbortController();
      const timer = spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
      try {
        let ended = false;
        const running = runStages([spin], options).finally(() => (ended = true));
        const started = () => existsSync(dir.join("child")) && readFileSync(dir.join("child"), "utf8").endsWith("\n");
        while (!started() && !ended) await Bun.sleep(10);
        expect(timer.mock.calls).toEqual([[1000]]);
        const due = performance.now();
        limit.abort();
        const report = await running;
        expect(report.outcomes[0]).toMatchObject({ status: "fail", reason: "timed out after 1s" });
        expect(performance.now() - due).toBeLessThan(10_000);
        const child = Number(readFileSync(dir.join("child"), "utf8").trim());
        expect(await processGone(child)).toBe(true);
      } finally {
        timer.mockRestore();
      }
    });

    it("fails a stage that exits without returning, whatever its exit code", async () => {
      using dir = tmpDir();
      const { options } = setup({ rerun: "off" });
      const report = await runStages([fn(dir.path, "quits", "process.exit(0);")], options);
      expect(report.outcomes[0]).toMatchObject({
        status: "fail",
        reason: "exited (exit code 0) without returning a result",
      });
    });

    it("fails a function stage with no module, and a module without the stage", async () => {
      using dir = tmpDir();
      const { options } = setup({ rerun: "off", failFast: false });
      const loose = { stage: { id: "loose", description: "", command: async () => true }, deps: [] };
      const wrong = {
        ...fn(dir.path, "real", "return true;"),
        stage: { id: "other", description: "", command: async () => true },
      };
      const report = await runStages([loose, wrong], options);
      expect(report.outcomes[0]?.reason).toBe("a function stage must be the default export of a *.stage.ts module");
      expect(report.outcomes[1]?.reason).toBe("exited (exit code 1) without returning a result");
    });

    it("does not start when the run was interrupted before it", async () => {
      using dir = tmpDir();
      const { options, log } = setup({ interrupt: AbortSignal.abort() });
      const report = await runStages(
        [fn(dir.path, "t", `require("node:fs").writeFileSync("${dir.join("ran")}", "");`)],
        options,
      );
      expect(report.outcomes[0]?.status).toBe("blocked");
      expect(report.interrupted).toBe(true);
      expect(existsSync(dir.join("ran"))).toBe(false);
      expect(log.text()).toContain("❌ Not done: interrupted");
    });
  });

  it("does not start a stage still waiting when the deadline passed", async () => {
    using dir = tmpDir();
    const { options } = setup({ deadlineMs: 200, failFast: false, stageTimeoutMs: 60_000 });
    const plan = [
      { stage: sh("slow", "sleep 30"), deps: [] },
      { stage: sh("next", `touch ${dir.join("ran")}`), deps: [] },
    ];
    const report = await runStages(plan, options);
    expect(report.outcomes.map((o) => o.status)).toEqual(["fail", "blocked"]);
    expect(existsSync(dir.join("ran"))).toBe(false);
  });

  it("ends what a command left running, with a warning", async () => {
    const { options } = setup();
    const report = await runStages(chain(sh("t", "sleep 30 &")), options);
    expect(report.outcomes[0]).toMatchObject({
      status: "pass",
      warnings: ["t left processes running when it exited; they were ended"],
    });
  });

  it("skips a stage its context filter rules out, and lets its dependents run", async () => {
    const { options, log } = setup({ context: "ci" });
    const report = await runStages(chain(sh("t", "exit 1", { ci: false }), sh("u", "true")), options);
    expect(report.outcomes.map((o) => o.status)).toEqual(["skipped", "pass"]);
    expect(log.text()).toContain("skipped in ci");
  });

  it("shows the argv its context filter chose, not the stage's own", async () => {
    const { options, log } = setup({ context: "ci" });
    const stage: Stage = {
      id: "t",
      description: "t stage",
      command: ["echo"],
      args: ["--write", "x"],
      ci: (o) => ({ ...o, args: o.args.filter((a) => a !== "--write") }),
    };
    await runStages(chain(stage), options);
    expect(log.text()).toContain("info   $ echo x");
    expect(log.text()).not.toContain("--write");
  });

  it("side by side, prints each stage's log whole", async () => {
    const { options, log } = setup({ cores: 4 });
    const plan = ["a", "b"].map((id) => ({ stage: sh(id, `echo ${id}1; sleep 0.1; echo ${id}2`), deps: [] }));
    const report = await runStages(plan, { ...options, verbose: true });
    expect(report.success).toBe(true);
    // Both ran at once, yet each stage's lines arrive as one unbroken block: header, command, output, verdict.
    const block = (id: string) => {
      const start = log.lines.findIndex((l) => l.includes(`] ${id} `));
      return log.lines.slice(start, start + 4).map((l) => l.replace(TIME, "(t)"));
    };
    expect(block("a")).toEqual([
      "info \n[1/2] a a stage",
      "info   $ sh -c echo a1; sleep 0.1; echo a2",
      "info a1\na2",
      "info   ✓ a (t)",
    ]);
    expect(block("b")[2]).toBe("info b1\nb2");
  });

  it("reports a stop with no failed stage (each waits on the other, so neither starts)", async () => {
    const { options, log } = setup();
    const none = await runStages(
      [
        { stage: sh("b", "true"), deps: [1] },
        { stage: sh("x", "exit 1"), deps: [0] },
      ],
      options,
    );
    expect(none.outcomes.map((o) => o.status)).toEqual(["blocked", "blocked"]);
    expect(log.text()).toContain("stopped before every stage ran");
  });
});

describe("applyFilter", () => {
  const base = { args: ["a"] } as unknown as StageOptions;
  const stage = (ci: Stage["ci"]): Stage => ({
    id: "s",
    description: "",
    command: "true",
    ...(ci === undefined ? {} : { ci }),
  });
  it("passes, skips or rewrites by context", () => {
    expect(applyFilter(stage(undefined), base, "ci")).toBe(base);
    expect(applyFilter(stage(true), base, "ci")).toBe(base);
    expect(applyFilter(stage(false), base, "ci")).toBeUndefined();
    expect(
      applyFilter(
        stage(() => true),
        base,
        "ci",
      ),
    ).toBe(base);
    expect(
      applyFilter(
        stage(() => false),
        base,
        "ci",
      ),
    ).toBeUndefined();
    expect(
      applyFilter(
        stage((o) => ({ ...o, args: [...o.args, "--check"] })),
        base,
        "ci",
      )?.args,
    ).toEqual(["a", "--check"]);
    expect(applyFilter(stage(false), base, "sh")).toBe(base);
  });
});

describe("argvOf", () => {
  it("splits strings on whitespace and appends args", () => {
    expect(argvOf("  bun   test ", ["--bail"])).toEqual(["bun", "test", "--bail"]);
    expect(argvOf(["a b", "c"])).toEqual(["a b", "c"]);
  });
});
