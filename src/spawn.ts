import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Child processes, run so that a deadline can always end them.
 *
 * Each child starts `detached`: it leads a new process group, and its descendants inherit that
 * group unless they leave it themselves. Signalling `-pid` therefore reaches the whole tree at
 * once, including the grandchild that outlives a killed parent. Only groups this process started
 * are ever signalled.
 *
 * Output goes to two temp files, unlinked before the child starts, rather than to pipes. A pipe
 * fills when the reader is busy, and the runner's thread is shared with in-process stages; a child
 * blocked writing to a full pipe can stall long enough to trip its own timeouts. A file never pushes
 * back, and an unlinked one leaves nothing behind if this process is killed.
 *
 * Exits are awaited as promises, never listened for as events, so an exit that happens before the
 * caller is ready is still seen.
 */

/** How long a group gets to exit after SIGTERM before SIGKILL. */
export const TERM_GRACE_MS = 2000;
const POLL_MS = 20;

const live = new Set<number>();
/** The groups started inside the current stage, so its deadline can end exactly those. */
const owner = new AsyncLocalStorage<Set<number>>();

export interface SpawnOptions {
  cwd: string;
  /** `undefined` values are left out of the child's environment. */
  env: Record<string, string | undefined>;
  /** Aborting it ends the child's whole group. */
  signal?: AbortSignal;
  /** SIGTERM-to-SIGKILL grace. Default {@link TERM_GRACE_MS}. */
  graceMs?: number;
}

export interface SpawnResult {
  /** Exit code, or `null` when a signal ended the child or it never started. */
  code: number | null;
  /** The signal that ended the child, if one did. */
  signal: string | null;
  stdout: string;
  stderr: string;
  /** The abort signal fired before the child finished on its own. */
  aborted: boolean;
  /** The child could not be started (not found, not executable). */
  error?: string;
}

/** Run `argv`, capture its output, and end its whole process group if `signal` aborts first. */
export async function spawnCaptured(argv: readonly string[], options: SpawnOptions): Promise<SpawnResult> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env)) if (value !== undefined) env[key] = value;
  using capture = captureFiles();

  let child: Bun.Subprocess;
  try {
    child = Bun.spawn({
      cmd: [...argv],
      cwd: options.cwd,
      env,
      stdin: "ignore",
      stdout: capture.stdout,
      stderr: capture.stderr,
      detached: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { code: null, signal: null, stdout: "", stderr: "", aborted: false, error: message };
  }

  const pid = child.pid;
  const mine = owner.getStore();
  live.add(pid);
  mine?.add(pid);
  try {
    const aborted = await Promise.race([child.exited.then(() => false), abortion(options.signal)]);
    if (aborted) await endGroups([pid], options.graceMs);
    await child.exited;
    const endedBy = child.signalCode === null ? null : String(child.signalCode);
    return { code: child.exitCode, signal: endedBy, ...capture.read(), aborted };
  } finally {
    live.delete(pid);
    mine?.delete(pid);
  }
}

/** Run `work` so that every child it spawns can be ended together with {@link endOwned}. */
export function withOwnedGroups<T>(work: () => Promise<T>): { result: Promise<T>; groups: Set<number> } {
  const groups = new Set<number>();
  return { result: owner.run(groups, work), groups };
}

/** End the groups in `groups` (a stage's), returning any that survived SIGKILL. */
export const endOwned = (groups: Set<number>, graceMs?: number): Promise<number[]> => endGroups([...groups], graceMs);

/** End every group this process started and has not seen exit. For the run's deadline and Ctrl-C. */
export const endAll = (graceMs?: number): Promise<number[]> => endGroups([...live], graceMs);

/** Groups still running. */
export const liveGroups = (): number[] => [...live];

/**
 * SIGTERM each group, wait for it to go, SIGKILL what is left, and wait again. Returns the groups
 * still alive after all that, which should never happen and must be reported if it does.
 */
async function endGroups(pids: number[], graceMs: number = TERM_GRACE_MS): Promise<number[]> {
  for (const pid of pids) signal(pid, "SIGTERM");
  await until(() => !pids.some(groupAlive), graceMs);
  const stubborn = pids.filter(groupAlive);
  for (const pid of stubborn) signal(pid, "SIGKILL");
  await until(() => !stubborn.some(groupAlive), graceMs);
  return stubborn.filter(groupAlive);
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    // ESRCH: the group is gone. EPERM: on macOS a group whose last member is an unreaped zombie.
    return false;
  }
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(-pid, name);
  } catch {
    // The group exited between the check and the signal.
  }
}

/** Poll `done` on the monotonic clock until it holds or `ms` passes. */
async function until(done: () => boolean, ms: number): Promise<void> {
  const end = performance.now() + ms;
  while (!done() && performance.now() < end) await Bun.sleep(POLL_MS);
}

/** Resolves `true` when `signal` aborts; never resolves without one. */
function abortion(signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal === undefined) return;
    if (signal.aborted) resolve(true);
    else signal.addEventListener("abort", () => resolve(true), { once: true });
  });
}

/** Two unlinked temp files, readable through their descriptors until disposed. */
function captureFiles(): { stdout: number; stderr: number; read(): { stdout: string; stderr: string } } & Disposable {
  const dir = mkdtempSync(join(tmpdir(), "am-i-done-"));
  let stdout: number;
  let stderr: number;
  try {
    stdout = openSync(join(dir, "stdout"), "w+");
    stderr = openSync(join(dir, "stderr"), "w+");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return {
    stdout,
    stderr,
    read: () => ({ stdout: readAll(stdout), stderr: readAll(stderr) }),
    [Symbol.dispose]: () => {
      closeSync(stdout);
      closeSync(stderr);
    },
  };
}

/** The file's whole content, by positional reads, so the shared offset the child writes at never moves. */
function readAll(fd: number): string {
  const buffer = Buffer.alloc(fstatSync(fd).size);
  let at = 0;
  while (at < buffer.length) {
    const n = readSync(fd, buffer, at, buffer.length - at, at);
    if (n === 0) break;
    at += n;
  }
  return buffer.toString("utf8", 0, at);
}
