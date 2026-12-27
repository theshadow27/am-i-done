import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { basename, join } from "node:path";

import { tmpDir } from "./tmp.js";

/**
 * Child processes, run so that nothing they start can outlive them.
 *
 * Each child starts `detached`: it leads a new process group, and its descendants inherit that
 * group unless they leave it themselves. Signalling `-pid` therefore reaches the whole tree at
 * once, including the grandchild that outlives a killed parent. Only groups this process started
 * are ever signalled. A group still alive when its leader exits (a server a test forgot to stop) is
 * ended then, and the result says so.
 *
 * Detached children get neither the terminal's signals nor this process's death, so a watchdog
 * holds the list of live groups on a pipe from this process: when the pipe closes, however this
 * process ended (SIGKILL included), it ends every group still listed. One gap remains: a child is
 * listed just after it starts, since only then is its pid known, and a SIGKILL of this process
 * between the two leaves that child running. The gap is microseconds long, and longer when the host
 * is so busy that this process is paused in it. The watchdog starts before the first child, so that
 * its own start is not in the gap. Holding each child back in a shell until it is listed would close
 * it, for some 4 ms a child and an environment that shell has changed.
 *
 * Output goes to one temp file, unlinked before the child starts, rather than to pipes. A pipe fills
 * when the reader is busy, and a child blocked writing to a full pipe can stall long enough to trip
 * its own timeouts. A file never pushes back, and an unlinked one leaves nothing behind if this
 * process is killed. stdout and stderr share it, so their lines stay in the order they were written.
 *
 * Exits are awaited as promises, never listened for as events, so an exit that happens before the
 * caller is ready is still seen.
 */

/** How long a group gets to exit after SIGTERM before SIGKILL. */
export const TERM_GRACE_MS = 2000;
const POLL_MS = 20;

const live = new Set<number>();
/** Groups already sent SIGTERM. A second caller waits for them and does not signal again. */
const termed = new Set<number>();

export interface SpawnOptions {
  cwd: string;
  /** `undefined` values are left out of the child's environment. */
  env: Record<string, string | undefined>;
  /** Aborting it ends the child's whole group. */
  signal?: AbortSignal;
  /** SIGTERM-to-SIGKILL grace. Default {@link TERM_GRACE_MS}. */
  graceMs?: number;
  /**
   * For a caller that fails on `leftovers`: what is still running gets this long to finish exiting
   * (a server killed as the suite ended), an exited process nobody has reaped does not count, and
   * `survivors` names the rest. Absent, `leftovers` is whatever is there the moment the child exits.
   */
  settleMs?: number;
}

export interface SpawnResult {
  /** Exit code, or `null` when a signal ended the child or it never started. */
  code: number | null;
  /** The signal that ended the child, if one did. */
  signal: string | null;
  /** stdout and stderr, interleaved as written. */
  output: string;
  /** The abort signal fired before the child finished on its own. */
  aborted: boolean;
  /** Processes the child started were still running when it exited, and were ended. */
  leftovers: boolean;
  /** With `settleMs`: each leftover process, as `<pid> <command line>`. Empty where nothing can list them. */
  survivors?: string[] | undefined;
  /** The child could not be started (not found, not executable). */
  error?: string;
}

/** Run `argv`, capture its output, and end its whole process group if `signal` aborts first. */
export async function spawnCaptured(argv: readonly string[], options: SpawnOptions): Promise<SpawnResult> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env)) if (value !== undefined) env[key] = value;
  using capture = captureFile();
  watch();

  let child: Bun.Subprocess;
  try {
    child = Bun.spawn({
      cmd: [...argv],
      cwd: options.cwd,
      env,
      stdin: "ignore",
      stdout: capture.fd,
      stderr: capture.fd,
      detached: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { code: null, signal: null, output: "", aborted: false, leftovers: false, error: message };
  }

  const pid = child.pid;
  track(pid);
  const done = new AbortController();
  try {
    const aborted = await Promise.race([child.exited.then(() => false), abortion(options.signal, done.signal)]);
    if (aborted) await endGroups([pid], options.graceMs);
    await child.exited;
    const { leftovers, survivors } = aborted ? { leftovers: false } : await remaining(pid, options.settleMs);
    if (leftovers) await endGroups([pid], options.graceMs);
    const endedBy = child.signalCode === null ? null : String(child.signalCode);
    return { code: child.exitCode, signal: endedBy, output: capture.read(), aborted, leftovers, survivors };
  } finally {
    done.abort();
    untrack(pid);
  }
}

/** What of `group` outlived its leader. */
async function remaining(group: number, settleMs?: number): Promise<{ leftovers: boolean; survivors?: string[] }> {
  if (settleMs === undefined) return { leftovers: groupAlive(group) };
  await until(() => !groupAlive(group), settleMs);
  if (!groupAlive(group)) return { leftovers: false };
  const members = groupMembers(group, processes());
  return { leftovers: members === undefined || members.length > 0, survivors: members ?? [] };
}

export interface Process {
  pid: number;
  /** The process group it is in. */
  group: number;
  /** Exited, and not yet reaped by its parent. */
  zombie: boolean;
  command: string;
}

/**
 * Every process this one can see: from `/proc` where there is one, else from `ps`. `undefined` when
 * neither answers. Not `ps` alone: slim container images have none, and they are also where pid 1
 * often reaps nobody, so a child that was stopped properly stays a zombie and must be told from one
 * still running.
 */
export function processes(proc = "/proc", ps = "ps"): Process[] | undefined {
  if (existsSync(join(proc, "self", "stat")))
    return readdirSync(proc)
      .filter((name) => /^\d+$/.test(name))
      .flatMap((pid) => fromProc(join(proc, pid)));
  try {
    const listed = Bun.spawnSync([ps, "-A", "-ww", "-o", "pid=,pgid=,stat=,args="], { stderr: "ignore" });
    return listed.success ? listed.stdout.toString().split("\n").flatMap(fromPs) : undefined;
  } catch {
    return undefined; // No `ps` to run.
  }
}

function fromPs(line: string): Process[] {
  const [, pid, group, stat, command] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line) ?? [];
  if (stat === undefined) return [];
  return [{ pid: Number(pid), group: Number(group), zombie: stat.startsWith("Z"), command: command ?? "" }];
}

/** `<pid> (<name>) <state> <parent> <group> …`; the name can hold spaces and parentheses. */
function fromProc(dir: string): Process[] {
  try {
    const stat = readFileSync(join(dir, "stat"), "utf8");
    const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const args = readFileSync(join(dir, "cmdline"), "utf8").split("\0").join(" ").trim();
    const command = args || stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
    return [{ pid: Number(basename(dir)), group: Number(group), zombie: state === "Z", command }];
  } catch {
    return []; // It exited while the list was read.
  }
}

const COMMAND_SHOWN = 120;

/**
 * The live processes of process group `group`, as `<pid> <command>`. The group, and not the parent,
 * is what ties an orphan to the child that started it: a process whose parent exits is handed to
 * pid 1, but keeps its group. Only a descendant can be in it, because the child leads a session of
 * its own and a process can only join a group of its own session; and the kernel does not reuse the
 * number while the group has a member. So another run's process is never in this list.
 */
export const groupMembers = (group: number, all: readonly Process[] | undefined): string[] | undefined =>
  all
    ?.filter((p) => p.group === group && !p.zombie)
    .map(
      ({ pid, command }) =>
        `${pid} ${command.length > COMMAND_SHOWN ? `${command.slice(0, COMMAND_SHOWN - 1)}…` : command}`,
    );

/** End every group this process started and has not seen end. For the run's deadline and Ctrl-C. */
export const endAll = (graceMs?: number): Promise<number[]> => endGroups([...live], graceMs);

/** Groups still running. */
export const liveGroups = (): number[] => [...live];

/**
 * SIGTERM each group, wait for it to go, SIGKILL what is left, and wait again. Returns the groups
 * still alive after all that, which should never happen and must be reported if it does.
 *
 * A group is sent SIGTERM once. A second signal can kill a command that restored the default action
 * and is still writing its last output. Every caller still waits, each for its own grace, and
 * SIGKILL still follows if the group is alive when that grace ends.
 */
export async function endGroups(pids: number[], graceMs: number = TERM_GRACE_MS): Promise<number[]> {
  for (const pid of pids) {
    // Drop a dead pid so a later group that reused the number is not treated as already signalled.
    if (!groupAlive(pid)) termed.delete(pid);
    if (termed.has(pid)) continue;
    if (groupAlive(pid)) termed.add(pid);
    signal(pid, "SIGTERM");
  }
  await until(() => !pids.some(groupAlive), graceMs);
  const stubborn = pids.filter(groupAlive);
  for (const pid of stubborn) signal(pid, "SIGKILL");
  await until(() => !stubborn.some(groupAlive), graceMs);
  for (const pid of pids) if (!groupAlive(pid)) termed.delete(pid);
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

/** Resolves `true` when `signal` aborts; never resolves without one. Its listener goes when `until` aborts. */
function abortion(signal: AbortSignal | undefined, until: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal === undefined) return;
    if (signal.aborted) resolve(true);
    else signal.addEventListener("abort", () => resolve(true), { once: true, signal: until });
  });
}

/**
 * Reads `+ <pid>` and `- <pid>` lines until its stdin closes, then ends the groups still listed. A
 * group is listed only while this process knows it is running, so a reused pid is never signalled.
 */
const WATCHDOG = `live=" "
while read -r op pid; do
  case $op in
    +) live="$live$pid " ;;
    -) case $live in *" $pid "*) live="\${live%% $pid *} \${live#* $pid }" ;; esac ;;
  esac
done
[ "$live" = " " ] && exit 0
for p in $live; do kill -TERM -"$p" 2>/dev/null; done
sleep ${TERM_GRACE_MS / 1000}
for p in $live; do kill -KILL -"$p" 2>/dev/null; done`;

let watchdog: Bun.FileSink | undefined;

/** The watchdog's list, starting the watchdog on first use. */
function watch(): Bun.FileSink {
  if (watchdog === undefined) {
    const dog = Bun.spawn({
      cmd: ["sh", "-c", WATCHDOG],
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    dog.unref();
    watchdog = dog.stdin;
  }
  return watchdog;
}

function tell(line: string): void {
  const list = watch();
  list.write(`${line}\n`);
  list.flush();
}

function track(pid: number): void {
  live.add(pid);
  tell(`+ ${pid}`);
}

function untrack(pid: number): void {
  live.delete(pid);
  termed.delete(pid);
  tell(`- ${pid}`);
}

/** One unlinked temp file, readable through its descriptor until disposed. */
function captureFile(): { fd: number; read(): string } & Disposable {
  using dir = tmpDir("capture-");
  const fd = openSync(dir.join("output"), "w+");
  return { fd, read: () => readAll(fd), [Symbol.dispose]: () => closeSync(fd) };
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
