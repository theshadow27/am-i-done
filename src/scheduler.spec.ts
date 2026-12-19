import { describe, expect, it } from "bun:test";

import { conflicts, coresFor, coreSlack, pathsOverlap, schedule, type Task } from "./scheduler.js";

const task = (over: Partial<Task> = {}): Task => ({ deps: [], reads: ["*"], writes: [], cores: 1, ...over });

/** A run function whose tasks finish only when the spec says so, recording start order. */
function controlled(results: Record<number, boolean | "throw">) {
  const started: number[] = [];
  const release = new Map<number, () => void>();
  const run = (i: number) =>
    new Promise<boolean>((resolve, reject) => {
      started.push(i);
      release.set(i, () => (results[i] === "throw" ? reject(new Error("boom")) : resolve(results[i] ?? true)));
    });
  const finish = async (i: number) => {
    release.get(i)?.();
    await Bun.sleep(0);
  };
  return { run, started, finish };
}

describe("pathsOverlap / conflicts", () => {
  it.each([
    ["*", "*", true],
    ["*", "src/a.ts", true],
    ["src/a.ts", "*", true],
    ["*", "dist/x.js", false],
    ["node_modules", "*", false],
    ["src", "src/a.ts", true],
    ["src/a.ts", "src/b.ts", false],
    ["src/", "src", true],
  ])("%s ~ %s is %s", (a, b, overlap) => expect(pathsOverlap(a, b)).toBe(overlap));

  it("a writer conflicts with readers and writers of the same paths; readers never conflict", () => {
    expect(conflicts(task(), task())).toBe(false);
    expect(conflicts(task({ writes: ["*"] }), task())).toBe(true);
    expect(conflicts(task(), task({ writes: ["*"] }))).toBe(true);
    expect(conflicts(task({ reads: [], writes: ["dist"] }), task())).toBe(false);
    expect(conflicts(task({ reads: [], writes: ["dist"] }), task({ reads: ["dist/a"] }))).toBe(true);
  });
});

describe("coresFor", () => {
  it("charges at least one and at most the budget", () => {
    expect(coresFor({ cores: 0 }, 4)).toBe(1);
    expect(coresFor({ cores: 2.2 }, 4)).toBe(3);
    expect(coresFor({ cores: 9 }, 4)).toBe(4);
    expect(coresFor({ cores: "max" }, 4)).toBe(4);
    expect(coresFor({ cores: "max" }, 0)).toBe(1);
  });
});

describe("schedule", () => {
  it("runs independent tasks side by side within the budget", async () => {
    const c = controlled({});
    const done = schedule([task(), task(), task()], 2, c.run, { failFast: true });
    await Bun.sleep(0);
    expect(c.started).toEqual([0, 1]);
    await c.finish(0);
    expect(c.started).toEqual([0, 1, 2]);
    await c.finish(1);
    await c.finish(2);
    const result = await done;
    expect(result.outcomes).toEqual([true, true, true]);
    expect(result.spans.every((s) => s !== undefined && s.cores === 1)).toBe(true);
  });

  it("waits for dependencies and for conflicting writers", async () => {
    const c = controlled({});
    const tasks = [task({ writes: ["*"] }), task(), task({ deps: [1] })];
    const done = schedule(tasks, 8, c.run, { failFast: true });
    await Bun.sleep(0);
    expect(c.started).toEqual([0]);
    await c.finish(0);
    expect(c.started).toEqual([0, 1]);
    await c.finish(1);
    expect(c.started).toEqual([0, 1, 2]);
    await c.finish(2);
    expect((await done).outcomes).toEqual([true, true, true]);
  });

  it("lets a task larger than the budget run alone", async () => {
    const c = controlled({});
    const done = schedule([task({ cores: "max" }), task()], 2, c.run, { failFast: true });
    await Bun.sleep(0);
    expect(c.started).toEqual([0]);
    await c.finish(0);
    await c.finish(1);
    expect((await done).outcomes).toEqual([true, true]);
  });

  it("with failFast, starts nothing after a failure but lets running tasks finish", async () => {
    const c = controlled({ 0: false });
    const done = schedule([task(), task(), task()], 2, c.run, { failFast: true });
    await Bun.sleep(0);
    await c.finish(0);
    expect(c.started).toEqual([0, 1]);
    await c.finish(1);
    expect((await done).outcomes).toEqual([false, true, undefined]);
  });

  it("without failFast, runs everything except what depends on a failure; a throw is a failure", async () => {
    const c = controlled({ 0: "throw" });
    const done = schedule([task(), task({ deps: [0] }), task()], 1, c.run, { failFast: false });
    await Bun.sleep(0);
    await c.finish(0);
    await c.finish(2);
    const result = await done;
    expect(result.outcomes).toEqual([false, undefined, true]);
    expect(result.spans[1]).toBeUndefined();
  });

  it("starts nothing once the signal aborts, and lets running tasks finish", async () => {
    const c = controlled({});
    const stop = new AbortController();
    const done = schedule([task(), task()], 1, c.run, { failFast: false, signal: stop.signal });
    await Bun.sleep(0);
    stop.abort();
    await c.finish(0);
    expect(c.started).toEqual([0]);
    expect((await done).outcomes).toEqual([true, undefined]);
  });
});

describe("coreSlack", () => {
  it("is the idle share of the budget over the run", () => {
    expect(coreSlack([], 4)).toEqual({ wallMs: 0, idle: 0 });
    expect(coreSlack([{ start: 5, end: 5, cores: 1 }], 4)).toEqual({ wallMs: 0, idle: 0 });
    const slack = coreSlack([{ start: 0, end: 10, cores: 2 }, undefined, { start: 0, end: 10, cores: 1 }], 4);
    expect(slack).toEqual({ wallMs: 10, idle: 0.25 });
  });
});
