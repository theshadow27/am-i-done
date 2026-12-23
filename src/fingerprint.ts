import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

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
 * The index a git hook's commit is made from, or `undefined` outside a hook. Git names it from the top of the
 * working tree, which may be above `root`; the hook's GIT_DIR has no say in where that is.
 */
export function hookIndex(root: string, env: Record<string, string | undefined>): string | undefined {
  const given = env["GIT_INDEX_FILE"];
  const top = given ? gitIn(root).run(["rev-parse", "--show-toplevel"]) : undefined;
  if (!given || top === undefined) return undefined;
  const path = resolve(top, given);
  // Git reads an index that is not there as an empty one, in which nothing is staged.
  return existsSync(path) ? path : undefined;
}
