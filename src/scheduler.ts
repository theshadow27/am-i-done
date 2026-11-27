/**
 * Runs a set of tasks side by side within a core budget. Pure: it knows nothing of stages, loggers
 * or processes.
 *
 * A task starts when everything in its `deps` has passed, nothing running conflicts with it, and
 * its cores fit what is left of the budget (a task alone always fits). Two tasks conflict when one
 * writes a path the other reads or writes; two readers never do.
 *
 * `"*"` stands for the source tree, which excludes build output: a task writing `dist/` does not
 * conflict with one reading `"*"`.
 */

export interface Task {
  /** Indexes of the tasks that must pass first. */
  deps: readonly number[];
  reads: readonly string[];
  writes: readonly string[];
  cores: number | "max";
}

/** Generated output. Not part of the `"*"` source tree. */
export const ARTIFACT_DIRS = ["node_modules", "dist", "build", "coverage", ".am-i-done"];

const segments = (path: string): string[] => path.split("/").filter(Boolean);
const isArtifact = (path: string): boolean => segments(path).some((part) => ARTIFACT_DIRS.includes(part));

/** Two claims touch the same files: equal, one a directory prefix of the other, or `"*"` and a source path. */
export function pathsOverlap(a: string, b: string): boolean {
  if (a === "*" || b === "*") return !isArtifact(a === "*" ? b : a);
  const [pa, pb] = [segments(a), segments(b)];
  return pa.slice(0, Math.min(pa.length, pb.length)).every((part, i) => part === pb[i]);
}

export function conflicts(a: Task, b: Task): boolean {
  const hits = (writes: readonly string[], others: readonly string[]) =>
    writes.some((w) => others.some((o) => pathsOverlap(w, o)));
  return hits(a.writes, [...b.reads, ...b.writes]) || hits(b.writes, a.reads);
}

/** What a task costs: at least 1, at most the whole budget. */
export function coresFor(task: Pick<Task, "cores">, budget: number): number {
  const want = task.cores === "max" ? budget : Math.ceil(task.cores);
  return Math.min(Math.max(1, want), Math.max(1, budget));
}

export interface Span {
  start: number;
  end: number;
  cores: number;
}

export interface ScheduleResult {
  /** Per task: `true`/`false` once it ran, `undefined` if it never started. */
  outcomes: Array<boolean | undefined>;
  spans: Array<Span | undefined>;
}

/**
 * Run every task it can. With `failFast`, a failure starts nothing new; tasks already running
 * finish. Once `signal` aborts, nothing new starts either. A task whose dependency failed never
 * starts. A throw from `run` counts as a failure.
 */
export async function schedule(
  tasks: readonly Task[],
  budget: number,
  run: (index: number) => Promise<boolean>,
  { failFast, signal }: { failFast: boolean; signal?: AbortSignal },
): Promise<ScheduleResult> {
  const outcomes: Array<boolean | undefined> = tasks.map(() => undefined);
  const spans: Array<Span | undefined> = tasks.map(() => undefined);
  const running = new Map<number, Promise<void>>();
  const started = new Set<number>();
  let used = 0;
  let stopped = false;

  const startable = (i: number, task: Task): boolean =>
    !started.has(i) &&
    task.deps.every((d) => outcomes[d] === true) &&
    [...running.keys()].every((r) => !conflicts(task, tasks[r] as Task)) &&
    (running.size === 0 || used + coresFor(task, budget) <= budget);

  const start = (i: number, task: Task): void => {
    const cost = coresFor(task, budget);
    const begun = performance.now();
    started.add(i);
    used += cost;
    const settle = (ok: boolean): void => {
      outcomes[i] = ok;
      spans[i] = { start: begun, end: performance.now(), cores: cost };
      used -= cost;
      running.delete(i);
      if (!ok && failFast) stopped = true;
    };
    running.set(
      i,
      run(i).then(settle, () => settle(false)),
    );
  };

  for (;;) {
    for (const [i, task] of tasks.entries()) if (!stopped && !signal?.aborted && startable(i, task)) start(i, task);
    if (running.size === 0) break;
    await Promise.race(running.values());
  }
  return { outcomes, spans };
}

/** Core-seconds the budget left idle over the run. Grades the schedule, not the tasks. */
export function coreSlack(spans: ReadonlyArray<Span | undefined>, budget: number): { wallMs: number; idle: number } {
  const ran = spans.filter((s): s is Span => s !== undefined);
  if (ran.length === 0) return { wallMs: 0, idle: 0 };
  const wallMs = Math.max(...ran.map((s) => s.end)) - Math.min(...ran.map((s) => s.start));
  const busy = ran.reduce((sum, s) => sum + s.cores * (s.end - s.start), 0);
  return { wallMs, idle: wallMs === 0 ? 0 : Math.max(0, 1 - busy / (budget * wallMs)) };
}
