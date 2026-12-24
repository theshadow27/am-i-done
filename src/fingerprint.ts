import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** What the two caches (the local skip and the spec cache) both hash, and how they ask git. */

export const sha = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** A file's content hash, or `absent`. */
export const fileHash = (path: string): string => (existsSync(path) ? sha(readFileSync(path)) : "absent");

/** Variables that differ on every run (a shell's, and the gate's own run id); hashing them would make every run unique. */
const VOLATILE_ENV = new Set(["_", "PWD", "OLDPWD", "SHLVL", "AM_I_DONE_RUN_ID"]);

/** The environment as sorted `NAME=value` lines, without the volatile variables. */
export const envLines = (env: Record<string, string | undefined>): string[] =>
  Object.keys(env)
    .filter((name) => !VOLATILE_ENV.has(name))
    .sort()
    .map((name) => `${name}=${env[name]}`);

/** Every root `.env*` file (Bun loads them for every run and test) as `name=hash` lines. */
export const dotenvLines = (root: string): string[] =>
  (existsSync(root) ? readdirSync(root) : [])
    .filter((name) => name.startsWith(".env"))
    .sort()
    .map((name) => `${name}=${fileHash(join(root, name))}`);

/** `env` without GIT_*: a hook's GIT_DIR / GIT_INDEX_FILE would point git at the hook's index. */
export const gitlessEnv = (env: Record<string, string | undefined> = process.env): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => !e[0].startsWith("GIT_") && e[1] !== undefined),
  );

/** `directory` and every one above it. */
export function directoriesUp(directory: string): string[] {
  const above = dirname(directory);
  return above === directory ? [directory] : [directory, ...directoriesUp(above)];
}

export interface Git {
  /** stdout, trimmed, or `undefined` on a non-zero exit. */
  run(args: string[], env?: Record<string, string>): string | undefined;
}

/** git in `root`, ignoring a hook's GIT_* variables. */
export function gitIn(root: string): Git {
  const base = gitlessEnv();
  return {
    run(args, env = {}) {
      const r = Bun.spawnSync(["git", ...args], {
        cwd: root,
        env: { ...base, ...env },
        stdout: "pipe",
        stderr: "ignore",
      });
      return r.exitCode === 0 ? r.stdout.toString().trim() : undefined;
    },
  };
}

/**
 * Where a project is in its repository: the repository's top, and the project's path below it with a
 * slash at the end, empty at the top itself. `undefined` outside a repository.
 */
export function placeInRepository(git: Git): { top: string; prefix: string } | undefined {
  const [top, prefix = ""] = git.run(["rev-parse", "--show-toplevel", "--show-prefix"])?.split("\n") ?? [];
  return top === undefined ? undefined : { top, prefix };
}

/**
 * The index a git hook's commit is made from, or `undefined` outside a hook and for a commit in another repository
 * than `root`'s. Git names it from the top of the working tree, which may be above `root`; the hook's GIT_DIR has no
 * say in where that is.
 */
export function hookIndex(root: string, env: Record<string, string | undefined>): string | undefined {
  const given = env["GIT_INDEX_FILE"];
  if (!given) return undefined;
  const git = gitIn(root);
  const [top, own] = git.run(["rev-parse", "--show-toplevel", "--absolute-git-dir"])?.split("\n") ?? [];
  if (top === undefined || own === undefined) return undefined;
  const path = resolve(top, given);
  // Git reads an index that is not there as an empty one, in which nothing is staged.
  if (!existsSync(path)) return undefined;
  // A hook may go on into a submodule, or any other repository. Git keeps its indexes, temporary ones too, right in
  // the git directory, and a submodule's is inside the outer one: only the same directory is the same repository.
  const dir = realpathSync(dirname(path));
  const foreign = dir !== realpathSync(own) && git.run(["rev-parse", "--resolve-git-dir", dir]) !== undefined;
  return foreign ? undefined : path;
}
