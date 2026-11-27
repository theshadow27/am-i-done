import { describe, expect, it } from "bun:test";
import { endAll, endOwned, liveGroups, spawnCaptured, withOwnedGroups } from "./spawn.ts";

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

/** A shell whose whole tree ignores SIGTERM and prints the pid of a backgrounded grandchild. */
const STUBBORN = ["sh", "-c", 'trap "" TERM; sleep 30 & echo "$!"; wait'];

describe("spawnCaptured", () => {
  it("captures both streams and the exit code", async () => {
    const r = await spawnCaptured(["sh", "-c", "echo out; echo err >&2; exit 3"], opts);
    expect(r).toEqual({ code: 3, signal: null, stdout: "out\n", stderr: "err\n", aborted: false });
  });

  it("passes the environment through, leaving out undefined values", async () => {
    const r = await spawnCaptured(["sh", "-c", "printenv KEPT; printenv DROPPED || echo unset"], {
      ...opts,
      env: { ...env, KEPT: "k" },
    });
    expect(r.stdout).toBe("k\nunset\n");
  });

  it("captures output far larger than a pipe buffer", async () => {
    const r = await spawnCaptured(["sh", "-c", "head -c 1000000 /dev/zero | tr '\\0' x"], opts);
    expect(r.stdout.length).toBe(1_000_000);
  });

  it("reports a command that cannot start", async () => {
    const r = await spawnCaptured(["definitely-not-a-command-am-i-done"], opts);
    expect(r.code).toBeNull();
    expect(r.error).toBeString();
  });

  it("ends the whole group, grandchildren included, when the signal aborts", async () => {
    const controller = new AbortController();
    const running = spawnCaptured(STUBBORN, { ...opts, signal: controller.signal });
    await Bun.sleep(100);
    controller.abort();
    const r = await running;
    expect(r.aborted).toBe(true);
    expect(r.signal).toBe("SIGKILL");
    const grandchild = Number(r.stdout.trim());
    expect(() => process.kill(grandchild, 0)).toThrow();
    expect(liveGroups()).toEqual([]);
  });

  it("ends a child at once when the signal has already aborted", async () => {
    const r = await spawnCaptured(["sleep", "30"], { ...opts, signal: AbortSignal.abort() });
    expect(r.aborted).toBe(true);
  });
});

describe("withOwnedGroups / endOwned / endAll", () => {
  it("ends exactly the groups a piece of work started", async () => {
    const outside = spawnCaptured(["sleep", "30"], opts);
    const { result, groups } = withOwnedGroups(() => spawnCaptured(STUBBORN, opts));
    await Bun.sleep(100);
    expect(groups.size).toBe(1);
    const [pid] = [...groups] as [number];
    expect(await endOwned(groups, 200)).toEqual([]);
    expect((await result).signal).toBe("SIGKILL");
    expect(groupAlive(pid)).toBe(false);
    expect(groups.size).toBe(0);
    expect(liveGroups()).toHaveLength(1);

    expect(await endAll(200)).toEqual([]);
    expect((await outside).signal).toBe("SIGTERM");
    expect(liveGroups()).toEqual([]);
  });
});
