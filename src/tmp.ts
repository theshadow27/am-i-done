import { constants, existsSync, mkdtempSync, openSync, readdirSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Temporary files that cannot outlive their owner.
 *
 * Every directory lives under one root per process, `<base>/amid-<pid>[n<pidns>]-XXXXXX`. A
 * directory is removed when its `using` scope ends; whatever a scope missed goes with the root when
 * the process exits; and the root of a process that never got to exit (SIGKILL, OOM, a crash) is
 * removed by the next process that makes one, which sees from the pid in the name that its owner is
 * gone. The random suffix means a reused pid never adopts a dead process's root. A pid read in
 * another pid namespace (a container sharing `/tmp`) proves nothing, so such roots are left alone.
 *
 * `<base>` is `$TMPDIR`, else the OS temp dir, resolved through symlinks so paths compare equal to
 * what git and `process.cwd()` report (on macOS `/var` is a link to `/private/var`).
 */

export const ROOT_PREFIX = "amid-";
const ROOT_NAME = new RegExp(`^${ROOT_PREFIX}(\\d+)(?:n(\\d+))?-`);

/** This process's pid namespace (Linux), or `undefined` where there is no `/proc`. */
export function pidNamespace(link = "/proc/self/ns/pid"): string | undefined {
  try {
    return /\[(\d+)\]/.exec(readlinkSync(link))?.[1];
  } catch {
    return undefined;
  }
}

const NAMESPACE = pidNamespace();

/** Alive, or not ours to judge: EPERM means it exists under another user. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The directory roots are made in. */
export const tmpBase = (): string => realpathSync(process.env["TMPDIR"] || tmpdir());

/**
 * Remove the roots in `base` whose process is dead. Returns the names removed. Never throws: another
 * run's leftovers must not fail this one.
 */
export function sweepDeadTmpRoots(
  base: string = tmpBase(),
  options: { alive?: (pid: number) => boolean; self?: number; namespace?: string | undefined } = {},
): string[] {
  const { alive = pidAlive, self = process.pid } = options;
  // Not a destructuring default: that would replace an explicit `undefined` (no namespace) with this one.
  const namespace = "namespace" in options ? options.namespace : NAMESPACE;
  const removed: string[] = [];
  const names = existsSync(base) ? readdirSync(base).sort() : [];
  for (const name of names) {
    const match = ROOT_NAME.exec(name);
    const pid = Number(match?.[1]);
    if (match === null || pid === self || alive(pid) || match[2] !== namespace) continue;
    try {
      rmSync(join(base, name), { recursive: true, force: true });
      removed.push(name);
    } catch {
      // Another user's root in a shared /tmp: not ours to remove.
    }
  }
  return removed;
}

let root: string | undefined;

/** This process's root, made (after a sweep of dead ones) on first use and removed at exit. */
export function tmpRoot(): string {
  if (root !== undefined && existsSync(root)) return root;
  const base = tmpBase();
  sweepDeadTmpRoots(base);
  const made = mkdtempSync(
    join(base, `${ROOT_PREFIX}${process.pid}${NAMESPACE === undefined ? "" : `n${NAMESPACE}`}-`),
  );
  if (root === undefined) process.once("exit", removeTmpRoot);
  root = made;
  return made;
}

/** The names left in this process's root: directories some scope never disposed. */
export const leftovers = (): string[] => (root !== undefined && existsSync(root) ? readdirSync(root).sort() : []);

/** Remove this process's root now. The next helper call makes a new one. */
export function removeTmpRoot(): void {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
}

/**
 * End of a test run: remove this process's root, and say what was still in it. Returns the warning,
 * or throws it when `strict`.
 */
export function closeTmpRoot({ strict }: { strict: boolean }): string | undefined {
  const left = leftovers();
  removeTmpRoot();
  if (left.length === 0) return undefined;
  const message = `am-i-done/tmp: ${left.length} temp dir(s) outlived their scope (${left.join(", ")}): create them with \`using\``;
  if (strict) throw new Error(message);
  return message;
}

const remove = (path: string) => rmSync(path, { recursive: true, force: true });
const removeAsync = (path: string) => rm(path, { recursive: true, force: true });

/** A directory removed when its scope ends: `using dir = tmpDir("x-")`. */
export class TmpDir implements Disposable, AsyncDisposable {
  readonly path: string;
  constructor(prefix = "tmp-") {
    this.path = mkdtempSync(join(tmpRoot(), prefix));
  }
  /** A path inside the directory. */
  join(...parts: string[]): string {
    return join(this.path, ...parts);
  }
  [Symbol.dispose](): void {
    remove(this.path);
  }
  [Symbol.asyncDispose](): Promise<void> {
    return removeAsync(this.path);
  }
}

export const tmpDir = (prefix?: string): TmpDir => new TmpDir(prefix);

/** A path to a file, in a directory of its own, removed when its scope ends. The file is not created. */
export class TmpFile implements Disposable, AsyncDisposable {
  readonly dir: TmpDir;
  readonly path: string;
  constructor(name = "file") {
    this.dir = new TmpDir("file-");
    this.path = this.dir.join(name);
  }
  [Symbol.dispose](): void {
    this.dir[Symbol.dispose]();
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.dir[Symbol.asyncDispose]();
  }
}

export const tmpFile = (name?: string): TmpFile => new TmpFile(name);

/**
 * An exclusive file in `dir`, for an atomic replace of a sibling. The name is random, the create
 * fails if the path already exists, and a symlink is not followed. The caller writes and renames.
 */
export function exclusiveTemp(dir: string, prefix: string): { path: string; fd: number } {
  const path = join(dir, `${prefix}${crypto.randomUUID()}.tmp`);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  return { path, fd };
}

/**
 * Many temporary things, released together, newest first, when the scope ends. Every cleanup runs
 * even when one throws; the errors are thrown together (`SuppressedError`) after the last.
 */
export class TmpScope implements Disposable, AsyncDisposable {
  readonly #cleanups: Array<() => void | Promise<void>> = [];
  dir(prefix?: string): string {
    const dir = new TmpDir(prefix);
    this.#cleanups.push(() => remove(dir.path));
    return dir.path;
  }
  file(name?: string): string {
    const file = new TmpFile(name);
    this.#cleanups.push(() => remove(file.dir.path));
    return file.path;
  }
  /** Run `cleanup` when the scope ends (stop a server, close a handle). */
  defer(cleanup: () => void | Promise<void>): void {
    this.#cleanups.push(cleanup);
  }
  /** A cleanup that returns a promise cannot be waited for here, so it is an error: use `await using`. */
  [Symbol.dispose](): void {
    using stack = new DisposableStack();
    for (const cleanup of this.#cleanups.splice(0)) {
      stack.defer(() => {
        const result = cleanup();
        if (!(result instanceof Promise)) return;
        result.catch(() => {
          /* reported by the throw below, which is what the caller sees */
        });
        throw new Error("a tmpScope with async cleanups must be released with `await using`");
      });
    }
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await using stack = new AsyncDisposableStack();
    for (const cleanup of this.#cleanups.splice(0)) stack.defer(cleanup);
  }
}

export const tmpScope = (): TmpScope => new TmpScope();

/**
 * A path that must still not exist when the scope ends: for asserting that code under test did not
 * write somewhere it should not. Disposal throws if it was created (and removes it).
 */
export class MissingPath implements Disposable {
  readonly path: string;
  readonly #dir: TmpDir;
  constructor(name = "must-not-exist") {
    this.#dir = new TmpDir("missing-");
    this.path = this.#dir.join(name);
  }
  [Symbol.dispose](): void {
    const created = existsSync(this.path);
    this.#dir[Symbol.dispose]();
    if (created) throw new Error(`${this.path} was created, and must not have been`);
  }
}

export const missingPath = (name?: string): MissingPath => new MissingPath(name);
