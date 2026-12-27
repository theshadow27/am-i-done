import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { endAll, endGroups, groupMembers, liveGroups, processes, spawnCaptured } from "./spawn.js";
import { processGone } from "./testing.js";
import { tmpDir } from "./tmp.js";

const env = { PATH: process.env["PATH"], DROPPED: undefined };
const opts = { cwd: process.cwd(), env, graceMs: 200 };

const groupAlive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(done: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = performance.now() + ms;
  while (!(await done()) && performance.now() < end) await Bun.sleep(20);
}

/**
 * A shell whose whole tree ignores SIGTERM. Once the trap is set it writes the pid of a backgrounded
 * grandchild to `ready`, so a spec can wait for that instead of guessing how long a busy host takes.
 * SIGKILL reaches a group one process at a time. The shell can see its grandchild die, and come back
 * from `wait`, before its own arrives, so it goes on to another sleep instead of exiting 0.
 */
const stubborn = (ready: string) => ["sh", "-c", `trap "" TERM; sleep 30 & echo "$!" > ${ready}; wait; exec sleep 30`];
const readyPid = async (path: string): Promise<number> => {
  const text = () => (existsSync(path) ? readFileSync(path, "utf8") : "");
  await until(() => text().endsWith("\n"));
  return Number(text().trim());
};

/**
 * Counts SIGTERMs. After the first it writes `handled`, stays up long enough that a second signal
 * cannot merge with the first, then prints the count and a last line. `stay` false keeps it running
 * until SIGKILL, so overlapping callers can be held to one SIGTERM and still escalate.
 */
async function countingChild(dir: string, stay: boolean): Promise<string[]> {
  const script = join(dir, "count.ts");
  const finish = stay
    ? `setTimeout(() => {
    console.log("SIGTERM received " + n + " time(s)");
    console.log("final output");
    process.exit(0);
  }, 500);`
    : "";
  await Bun.write(
    script,
    `import { writeFileSync } from "node:fs";
let n = 0;
process.on("SIGTERM", () => {
  n++;
  writeFileSync(${JSON.stringify(join(dir, "count"))}, String(n));
  if (n !== 1) return;
  writeFileSync(${JSON.stringify(join(dir, "handled"))}, "1");
  ${finish}
});
writeFileSync(${JSON.stringify(join(dir, "ready"))}, "1");
setInterval(() => {}, 1000);
`,
  );
  return [process.execPath, script];
}

describe("spawnCaptured", () => {
  it("captures both streams, in the order written, and the exit code", async () => {
    const r = await spawnCaptured(["sh", "-c", "echo out; echo err >&2; echo out2; exit 3"], opts);
    expect(r).toEqual({ code: 3, signal: null, output: "out\nerr\nout2\n", aborted: false, leftovers: false });
  });

  it("passes the environment through, leaving out undefined values", async () => {
    const r = await spawnCaptured(["sh", "-c", "printenv KEPT; printenv DROPPED || echo unset"], {
      ...opts,
      env: { ...env, KEPT: "k" },
    });
    expect(r.output).toBe("k\nunset\n");
  });

  it("captures output far larger than a pipe buffer", async () => {
    const r = await spawnCaptured(["sh", "-c", "head -c 1000000 /dev/zero | tr '\\0' x"], opts);
    expect(r.output.length).toBe(1_000_000);
  });

  it("reports a command that cannot start", async () => {
    const r = await spawnCaptured(["definitely-not-a-command-am-i-done"], opts);
    expect(r.code).toBeNull();
    expect(r.error).toBeString();
  });

  it("ends the whole group, grandchildren included, when the signal aborts", async () => {
    using dir = tmpDir();
    const controller = new AbortController();
    const running = spawnCaptured(stubborn(dir.join("ready")), { ...opts, signal: controller.signal });
    const grandchild = await readyPid(dir.join("ready"));
    controller.abort();
    const r = await running;
    expect(r.aborted).toBe(true);
    expect(r.signal).toBe("SIGKILL");
    expect(await processGone(grandchild)).toBe(true);
    expect(liveGroups()).toEqual([]);
  });

  it("ends a child at once when the signal has already aborted", async () => {
    const r = await spawnCaptured(["sleep", "30"], { ...opts, signal: AbortSignal.abort() });
    expect(r.aborted).toBe(true);
  });

  it("ends what a child left running when it exited, and says so", async () => {
    const r = await spawnCaptured(["sh", "-c", 'sleep 30 & echo "$!"'], opts);
    expect(r).toMatchObject({ code: 0, leftovers: true });
    expect(await processGone(Number(r.output.trim()))).toBe(true);
    expect(liveGroups()).toEqual([]);
  });
});

describe("endGroups", () => {
  it("passes over a group that is already gone", async () => {
    const child = Bun.spawn(["true"], { detached: true });
    await child.exited;
    expect(await endGroups([child.pid], 50)).toEqual([]);
  });

  it("sends SIGTERM once when two callers overlap, and still SIGKILLs a stubborn group", async () => {
    using dir = tmpDir();
    const child = Bun.spawn(await countingChild(dir.path, false), {
      detached: true,
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      await until(() => existsSync(dir.join("ready")));
      const slow = endGroups([child.pid], 400);
      await until(() => existsSync(dir.join("handled")));
      const fast = endGroups([child.pid], 50);
      expect(await Promise.all([slow, fast])).toEqual([[], []]);
      expect(readFileSync(dir.join("count"), "utf8")).toBe("1");
      expect(await processGone(child.pid)).toBe(true);
    } finally {
      await endGroups([child.pid], 50);
    }
  });
});

describe("endAll", () => {
  it("ends every group still running", async () => {
    const running = spawnCaptured(["sleep", "30"], opts);
    expect(liveGroups()).toHaveLength(1);
    expect(await endAll(200)).toEqual([]);
    expect((await running).signal).toBe("SIGTERM");
    expect(liveGroups()).toEqual([]);
  });

  it("sends SIGTERM once when endAll and the abort both end the same group", async () => {
    using dir = tmpDir();
    const controller = new AbortController();
    const running = spawnCaptured(await countingChild(dir.path, true), {
      ...opts,
      graceMs: 2000,
      signal: controller.signal,
    });
    await until(() => existsSync(dir.join("ready")));
    const ending = endAll(2000);
    // After the first SIGTERM is handled, a second cannot merge with it at the OS.
    await until(() => existsSync(dir.join("handled")));
    controller.abort();
    const result = await running;
    expect(await ending).toEqual([]);
    expect(result.aborted).toBe(true);
    expect(result.output).toBe("SIGTERM received 1 time(s)\nfinal output\n");
    expect(liveGroups()).toEqual([]);
  });
});

describe("the watchdog", () => {
  it("starts before the first child, so the child is listed as soon as it has a pid", () => {
    // A process of its own: this one's watchdog is already running.
    const script = `import { spawnCaptured } from ${JSON.stringify(join(import.meta.dir, "spawn.ts"))};
const spawn = Bun.spawn;
Bun.spawn = (options) => { console.log(options.stdin === "pipe" ? "watchdog" : options.cmd[0]); return spawn(options); };
await spawnCaptured(["true"], { cwd: "/", env: {} });`;
    const r = Bun.spawnSync(["bun", "-e", script], { stderr: "pipe" });
    expect(r.stdout.toString()).toBe("watchdog\ntrue\n");
  });

  it("ends the groups of a process that was killed once it had listed them", async () => {
    using dir = tmpDir();
    const script = dir.join("gate.ts");
    await Bun.write(
      script,
      `import { spawnCaptured } from ${JSON.stringify(join(import.meta.dir, "spawn.ts"))};
void spawnCaptured(["sh", "-c", 'echo "$$" > ${dir.join("pid")}; exec sleep 30'], { cwd: "/", env: {} });
// The call returns once the child is listed. Killed before that, this process leaves it running (see spawn.ts).
await Bun.write(${JSON.stringify(dir.join("listed"))}, "");
await Bun.sleep(30_000);`,
    );
    const gate = Bun.spawn(["bun", script], { stdout: "ignore", stderr: "ignore" });
    const pid = await readyPid(dir.join("pid"));
    await until(() => existsSync(dir.join("listed")));
    gate.kill("SIGKILL");
    await gate.exited;
    await until(() => !groupAlive(pid));
    expect(groupAlive(pid)).toBe(false);
  });
});

describe("settleMs", () => {
  it("waits for a group that is on its way out, and names one that is not", async () => {
    const settled = await spawnCaptured(["sh", "-c", "sleep 0.1 &"], { ...opts, settleMs: 5000 });
    expect(settled).toMatchObject({ leftovers: false });
    expect(settled.survivors).toBeUndefined();
    const left = await spawnCaptured(["sh", "-c", "sleep 32 &"], { ...opts, settleMs: 50 });
    expect(left.leftovers).toBe(true);
    expect(left.survivors).toEqual([expect.stringMatching(/^\d+ sleep 32$/)]);
  });
});

describe("processes", () => {
  it("reads /proc where there is one, passing over a process that has just gone", () => {
    using dir = tmpDir("proc-");
    const add = (pid: string, stat: string, cmdline: string) => {
      mkdirSync(dir.join(pid));
      writeFileSync(dir.join(pid, "stat"), stat);
      writeFileSync(dir.join(pid, "cmdline"), cmdline);
    };
    add("self", "", "");
    add("11", "11 (a (b) c) S 1 10 10 0 -1", "sleep\u000030\u0000");
    add("12", "12 (defunct) Z 1 10 10 0 -1", "");
    mkdirSync(dir.join("13"));
    expect(processes(dir.path)?.sort((a, b) => a.pid - b.pid)).toEqual([
      { pid: 11, group: 10, zombie: false, command: "sleep 30" },
      { pid: 12, group: 10, zombie: true, command: "defunct" },
    ]);
  });

  it("asks ps where there is not, and says nothing when that fails too", () => {
    using dir = tmpDir("no-proc-");
    const ps = dir.join("ps");
    writeFileSync(ps, "#!/bin/sh\necho '  11  10 Ss   sleep 30'\necho '  12  10 Z+   (sleep)'\n", { mode: 0o755 });
    expect(processes(dir.path, ps)).toEqual([
      { pid: 11, group: 10, zombie: false, command: "sleep 30" },
      { pid: 12, group: 10, zombie: true, command: "(sleep)" },
    ]);
    expect(processes(dir.path, "no-such-ps")).toBeUndefined();
    expect(processes(dir.path, "false")).toBeUndefined();
  });
});

describe("groupMembers", () => {
  it("names the live processes of one group", () => {
    const command = "x".repeat(200);
    const all = [
      { pid: 11, group: 10, zombie: false, command: "sleep 30" },
      { pid: 12, group: 10, zombie: true, command: "(sleep)" },
      { pid: 13, group: 100, zombie: false, command: "sleep 30" },
      { pid: 14, group: 10, zombie: false, command },
    ];
    expect(groupMembers(10, all)).toEqual(["11 sleep 30", `14 ${command.slice(0, 119)}…`]);
    expect(groupMembers(1, all)).toEqual([]);
    expect(groupMembers(10, undefined)).toBeUndefined();
  });
});
