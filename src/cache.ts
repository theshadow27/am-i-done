import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { dotenvLines, envLines, fileHash, type Git, gitIn, sha } from "./fingerprint.js";

/**
 * The local skip: a run whose whole state matches a recent pass is not run again.
 *
 * The state is more than the source. A recorded pass is keyed on HEAD and the working tree's
 * difference from it (tracked and untracked files git does not ignore, submodules too). What is staged
 * counts as well: it can differ under the same working tree, and a stage may check only that. So do Bun's
 * version, the OS and time zone, the context and mode, what `bun install` resolved, every root `.env*`
 * file, the caller's environment, and the date. Any change runs the gate. A pass is reused for at most
 * `max_age_minutes`, never in CI, and only when the tree did not change while it ran (a fixer rewrote
 * files): that run is not recorded.
 *
 * Not covered, by design: a hand-edited file inside node_modules (names and links are read, not
 * contents), and gitignored build output a stage regenerates.
 */

export const PASSES_FILE = "am-i-done-passes";
export const PASSES_KEPT = 50;

/** Fields before the path in a `git status --porcelain=v2` entry, by its kind. */
const FIELDS_BEFORE_PATH: Record<string, number> = { "1": 8, u: 10, "?": 1 };

/**
 * The working tree's difference from HEAD: every changed, deleted or untracked file git does not
 * ignore, with a hash of what is on disk now, and the same for each changed submodule. Read from
 * `git status`, which writes nothing (a scratch-index `git add` would put every untracked file into
 * the object store on every run).
 */
export function worktreeState(git: Git, root: string): string | undefined {
  const status = git.run(["status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames"], {
    GIT_OPTIONAL_LOCKS: "0",
  });
  if (status === undefined) return undefined;
  const lines = status
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const fields = entry.split(" ");
      const path = fields.slice(FIELDS_BEFORE_PATH[fields[0] as string] ?? 1).join(" ");
      const submodule = fields[0] !== "?" && fields[2]?.startsWith("S") === true;
      const inner = submodule ? (worktreeState(gitIn(join(root, path)), join(root, path)) ?? "unreadable") : "";
      return `${fields.slice(0, 2).join(" ")} ${path}=${submodule ? inner : fileHash(join(root, path))}`;
    });
  return sha([`head=${git.run(["rev-parse", "--verify", "-q", "HEAD"]) ?? "none"}`, ...lines.sort()].join("\n"));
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
  /** The index a git hook's commit is made from; absent, the repository's own. */
  index?: string | undefined;
}

/** The key a pass is recorded under, or `undefined` when the tree cannot be read (so the run goes ahead). */
export function stateKey(root: string, git: Git, input: StateInput): string | undefined {
  const tree = worktreeState(git, root);
  const own = input.index === undefined ? {} : { GIT_INDEX_FILE: input.index };
  const staged = git.run(["ls-files", "-s", "-z", ":/"], own);
  if (tree === undefined || staged === undefined) return undefined;
  const parts = [
    `tree=${tree}`,
    `staged=${sha(staged)}`,
    `bun=${Bun.version}`,
    `os=${process.platform}`,
    `tz=${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
    `context=${input.context}`,
    `mode=${input.mode}`,
    `node_modules=${nodeModulesFingerprint(root)}`,
    `dotenv=${sha(dotenvLines(root).join("\n"))}`,
    `env=${sha(envLines(input.env).join("\0"))}`,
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
