import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./testing.ts";

/**
 * The local skip: a run whose whole state matches a recent pass is not run again.
 *
 * The state is more than the source. A recorded pass is keyed on the working tree (tracked and
 * untracked files git does not ignore), Bun's version, the OS and time zone, the context and mode,
 * HEAD, what `bun install` resolved, every root `.env*` file, the caller's environment, and the
 * date. Any change runs the gate. A pass is reused for at most `max_age_minutes`, never in CI, and
 * only when the tree did not change while it ran (a fixer rewrote files): that run is not recorded.
 *
 * Not covered, by design: a hand-edited file inside node_modules (names and links are read, not
 * contents), and gitignored build output a stage regenerates.
 */

export const PASSES_FILE = "am-i-done-passes";
export const PASSES_KEPT = 50;

/** Variables a shell rewrites for every command; hashing them would make every run unique. */
const VOLATILE_ENV = new Set(["_", "PWD", "OLDPWD", "SHLVL"]);

export interface Git {
  /** Trimmed stdout, or `undefined` on a non-zero exit. */
  run(args: string[], env?: Record<string, string>): string | undefined;
}

/** git in `root`, ignoring a hook's GIT_* variables. */
export function gitIn(root: string): Git {
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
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

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** The working tree as a git tree id, untracked files included, without touching the real index. */
export function worktreeTree(git: Git): string | undefined {
  const index = git.run(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  if (index === undefined) return undefined;
  using dir = tempDir("am-i-done-index-");
  const scratch = join(dir.path, "index");
  if (existsSync(index)) copyFileSync(index, scratch);
  const env = { GIT_INDEX_FILE: scratch };
  if (git.run(["add", "-A"], env) === undefined) return undefined;
  return git.run(["write-tree"], env);
}

const listing = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

const entry = (dir: string, name: string): string => {
  const path = join(dir, name);
  return lstatSync(path).isSymbolicLink() ? `${name}->${readlinkSync(path)}` : name;
};

/**
 * What `bun install` resolved, without reading every file: the root `node_modules` entries (one
 * level into `@scope/`) with link targets, and the names in Bun's `.bun` store, which carry
 * versions. Installs, upgrades and relinks change it.
 */
export function nodeModulesFingerprint(root: string): string {
  const nm = join(root, "node_modules");
  if (!existsSync(nm)) return "absent";
  const names = listing(nm).flatMap((name) =>
    name.startsWith("@")
      ? listing(join(nm, name)).map((inner) => `${name}/${entry(join(nm, name), inner)}`)
      : [entry(nm, name)],
  );
  return sha([...names, "--", ...listing(join(nm, ".bun"))].join("\n"));
}

export interface StateInput {
  context: string;
  mode: string;
  env: Record<string, string | undefined>;
  today: string;
}

/** The key a pass is recorded under, or `undefined` when the tree cannot be read (so the run goes ahead). */
export function stateKey(root: string, git: Git, input: StateInput): string | undefined {
  const tree = worktreeTree(git);
  if (tree === undefined) return undefined;
  const dotenv = listing(root)
    .filter((name) => name.startsWith(".env"))
    .map((name) => `${name}=${sha(readFileSync(join(root, name), "utf8"))}`);
  const env = Object.keys(input.env)
    .filter((name) => !VOLATILE_ENV.has(name))
    .sort()
    .map((name) => `${name}=${input.env[name]}`);
  const parts = [
    `tree=${tree}`,
    `head=${git.run(["rev-parse", "--verify", "-q", "HEAD"]) ?? "none"}`,
    `bun=${Bun.version}`,
    `os=${process.platform}`,
    `tz=${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
    `context=${input.context}`,
    `mode=${input.mode}`,
    `node_modules=${nodeModulesFingerprint(root)}`,
    `dotenv=${sha(dotenv.join("\n"))}`,
    `env=${sha(env.join("\0"))}`,
    `date=${input.today}`,
  ];
  return sha(parts.join("\n")).slice(0, 32);
}

const passesPath = (git: Git): string | undefined => {
  const dir = git.run(["rev-parse", "--path-format=absolute", "--git-dir"]);
  return dir === undefined ? undefined : join(dir, PASSES_FILE);
};

/** Minutes since the newest pass under `key`, if it is younger than `maxAgeMs`. */
export function findPass(git: Git, key: string, now: Date, maxAgeMs: number): number | undefined {
  const path = passesPath(git);
  if (path === undefined || !existsSync(path)) return undefined;
  const at = readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.split(" "))
    .findLast(([k]) => k === key)?.[1];
  const age = at === undefined ? Number.NaN : now.getTime() - Date.parse(at);
  return age >= 0 && age <= maxAgeMs ? Math.floor(age / 60_000) : undefined;
}

/** Append a pass under `key`, keeping the newest {@link PASSES_KEPT}. */
export function recordPass(git: Git, key: string, now: Date): void {
  const path = passesPath(git);
  if (path === undefined) return;
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
  writeFileSync(path, `${[...lines, `${key} ${now.toISOString()}`].slice(-PASSES_KEPT).join("\n")}\n`);
}
