import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { bufferedLogger, COLOR, formatDuration, KEPT_LOGS, PLAIN, runOutput, silentLogger, styleFor } from "./log.js";
import { recordingLogger } from "./testing.js";
import { tmpDir } from "./tmp.js";

describe("styleFor", () => {
  it("colours a terminal unless NO_COLOR, and anything under FORCE_COLOR", () => {
    expect(styleFor({}, true)).toBe(COLOR);
    expect(styleFor({}, false)).toBe(PLAIN);
    expect(styleFor({ NO_COLOR: "1" }, true)).toBe(PLAIN);
    expect(styleFor({ FORCE_COLOR: "1" }, false)).toBe(COLOR);
    expect(styleFor({ FORCE_COLOR: "0" }, false)).toBe(PLAIN);
  });

  it("wraps and resets", () => {
    expect(COLOR.red("x")).toBe("\x1b[31mx\x1b[39m");
    expect(Bun.stripANSI(COLOR.bold(COLOR.dim(COLOR.green(COLOR.yellow(COLOR.cyan("y"))))))).toBe("y");
    expect(PLAIN.red("x")).toBe("x");
  });
});

describe("bufferedLogger", () => {
  it("holds lines until flushed, then replays them once in order", () => {
    const target = recordingLogger();
    const buffered = bufferedLogger(target);
    buffered.info("a");
    buffered.error("b");
    buffered.warn("c");
    buffered.debug("d");
    expect(target.lines).toEqual([]);
    buffered.flush();
    buffered.flush();
    expect(target.lines).toEqual(["info a", "error b", "warn c", "debug d"]);
  });
});

describe("silentLogger", () => {
  it("drops everything", () => {
    for (const level of ["debug", "info", "warn", "error"] as const) expect(silentLogger[level]("x")).toBeUndefined();
  });
});

describe("runOutput", () => {
  it("outside an agent, sends everything to the console and keeps no file", () => {
    using dir = tmpDir();
    const console = recordingLogger();
    const out = runOutput("sh", join(dir.path, "out"), console);
    out.log.info("detail");
    out.progress("[1/1] x");
    expect(console.lines).toEqual(["info detail"]);
    expect(out.finish(false)).toBeUndefined();
    expect(existsSync(join(dir.path, "out"))).toBe(false);
  });

  it("under an agent, files the detail, echoes warnings and errors, and keeps the file only on failure", () => {
    using dir = tmpDir();
    const console = recordingLogger();
    const out = runOutput("ai", dir.path, console);
    out.log.info("\x1b[31mred detail\x1b[39m", { n: 1 });
    out.log.debug("quiet");
    out.log.warn("careful");
    out.log.error("broken");
    out.progress("[1/2] typecheck");
    expect(console.lines).toEqual(["warn careful", "error broken", "info [1/2] typecheck"]);
    const kept = out.finish(false);
    expect(kept).toBeDefined();
    expect(readFileSync(kept as string, "utf8")).toBe("red detail {\n  n: 1,\n}\nquiet\ncareful\nbroken\n");

    const passing = runOutput("ai", dir.path, recordingLogger());
    passing.log.info("x");
    expect(passing.finish(true)).toBeUndefined();
    expect(readdirSync(dir.path)).toEqual([(kept as string).split("/").pop() as string]);
  });

  it("keeps only the newest logs", () => {
    using dir = tmpDir();
    for (let i = 0; i < KEPT_LOGS + 3; i++)
      writeFileSync(join(dir.path, `run-0000-${String(i).padStart(2, "0")}.log`), "");
    writeFileSync(join(dir.path, "other.txt"), "");
    runOutput("ai", dir.path, recordingLogger()).finish(true);
    const left = readdirSync(dir.path).sort();
    expect(left).toHaveLength(KEPT_LOGS + 1);
    expect(left).toContain("other.txt");
    expect(left).not.toContain("run-0000-00.log");
  });
});

describe("formatDuration", () => {
  it.each([
    [12.4, "12ms"],
    [1500, "1s"],
    [125_000, "2m 5s"],
  ])("%d ms is %s", (ms, text) => expect(formatDuration(ms)).toBe(text));
});
