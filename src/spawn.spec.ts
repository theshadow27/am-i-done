import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { endAll, endGroups, liveGroups, spawnCaptured } from "./spawn.js";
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
});

describe("endAll", () => {
  it("ends every group still running", async () => {
    const running = spawnCaptured(["sleep", "30"], opts);
    await Bun.sleep(50);
    expect(liveGroups()).toHaveLength(1);
    expect(await endAll(200)).toEqual([]);
    expect((await running).signal).toBe("SIGTERM");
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
