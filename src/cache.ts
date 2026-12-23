import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { discoverSpecs, reading, unreadable } from "./discover-specs.js";
import { dotenvLines, envLines, fileHash, type Git, gitIn, placeInRepository, sha } from "./fingerprint.js";

/**
 * The local skip: a run whose whole state matches a recent pass is not run again.
 *
 * The state is more than the source. A recorded pass is keyed on HEAD and the whole repository's
 * difference from it (tracked and untracked files git does not ignore, submodules too), the specs
 * git does not see (`bun test` runs an ignored one all the same), Bun's version, the OS and time
 * zone, the context and mode, what `bun install` resolved, every root `.env*` file, the caller's
 * environment, and the date. Any change runs the gate. A pass is reused for at most
 * `max_age_minutes`, never in CI, and only when the tree did not change while it ran (a fixer
 * rewrote files): that run is not recorded.
 *
 * Not covered, by design: a hand-edited file inside node_modules (names and links are read, not
 * contents), and any other gitignored file, such as build output a stage regenerates or a helper
 * only an ignored spec imports.
 */

export const PASSES_FILE = "am-i-done-passes";
export const PASSES_KEPT = 50;

/** Fields before the path in a `git status --porcelain=v2` entry, by its kind. */
const FIELDS_BEFORE_PATH: Record<string, number> = { "1": 8, u: 10, "?": 1 };

const entry = (dir: string, name: string): string => {
  const path = join(dir, name);
  return lstatSync(path).isSymbolicLink() ? `${name}->${readlinkSync(path)}` : name;
};

/** A changed path's content. git lists a link to a directory, and a repository inside this one, as one path. */
function onDisk(root: string, path: string): string {
  const full = join(root, path);
  // `statSync` alone would throw on a link to itself.
  if (existsSync(full) && statSync(full).isDirectory()) return entry(root, path);
  return reading(() => fileHash(full), unreadable("unreadable"));
}

/**
 * The working tree's difference from HEAD: every changed, deleted or untracked file git does not
 * ignore, with a hash of what is on disk now, and the same for each changed submodule. Read from
 * `git status`, which writes nothing (a scratch-index `git add` would put every untracked file into
 * the object store on every run).
 *
 * It is the whole repository's, wherever in it `git` runs: a project below the top imports from the
 * packages beside it and shares their lockfile. git names these paths from the top. `beside` leaves
 * out the files below that path.
 */
export function worktreeState(git: Git, beside?: string): string | undefined {
  const top = placeInRepository(git)?.top;
  const status = git.run(["status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames"], {
    GIT_OPTIONAL_LOCKS: "0",
  });
  if (top === undefined || status === undefined) return undefined;
  const lines = status
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const fields = entry.split(" ");
      const path = fields.slice(FIELDS_BEFORE_PATH[fields[0] as string] ?? 1).join(" ");
      const submodule = fields[0] !== "?" && fields[2]?.startsWith("S") === true;
      return { path, submodule, change: fields.slice(0, 2).join(" ") };
    })
    .filter(({ path }) => beside === undefined || !path.startsWith(beside))
    .map(
      ({ path, submodule, change }) =>
        `${change} ${path}=${submodule ? submoduleState(join(top, path)) : onDisk(top, path)}`,
    );
  return sha([`head=${git.run(["rev-parse", "--verify", "-q", "HEAD"]) ?? "none"}`, ...lines.sort()].join("\n"));
}

/** In a submodule that is not checked out, git would answer for the repository around it. */
const submoduleState = (path: string): string =>
  (existsSync(join(path, ".git")) ? worktreeState(gitIn(path)) : undefined) ?? "unreadable";

/**
 * The specs `bun test` runs whose content {@link worktreeState} does not hold, as `path=hash`: one
 * git ignores, and one behind a link, of which git records only where it points.
 */
function unseenSpecs(git: Git, root: string): string[] {
  const listed = new Set(git.run(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])?.split("\0"));
  return discoverSpecs(root)
    .filter((spec) => !listed.has(spec) || lstatSync(join(root, spec)).isSymbolicLink())
    .map((spec) => `${spec}=${onDisk(root, spec)}`);
}

const listing = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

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

/** The project's directory and those above it up to the repository's top: a workspace installs into the top one. */
function withParents({ top, prefix }: { top: string; prefix: string }): string[] {
  const names = prefix.split("/").filter(Boolean);
  return [top, ...names.map((_, i) => join(top, ...names.slice(0, i + 1)))];
}

export interface StateInput {
  context: string;
  mode: string;
  env: Record<string, string | undefined>;
  today: string;
}

/** The key a pass is recorded under, or `undefined` when the tree cannot be read (so the run goes ahead). */
export function stateKey(root: string, git: Git, input: StateInput): string | undefined {
  const place = placeInRepository(git);
  const tree = worktreeState(git);
  if (place === undefined || tree === undefined) return undefined;
  // A project in a folder the repository around it ignores: git reports no change to any of it.
  if (place.prefix !== "" && git.run(["check-ignore", "-q", "."]) !== undefined) return undefined;
  const parts = [
    // Several projects may share a repository, and with it the file the passes are in.
    `project=${place.prefix}`,
    `tree=${tree}`,
    `specs=${sha(unseenSpecs(git, root).join("\n"))}`,
    `bun=${Bun.version}`,
    `os=${process.platform}`,
    `tz=${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
    `context=${input.context}`,
    `mode=${input.mode}`,
    `node_modules=${withParents(place).map(nodeModulesFingerprint).join(" ")}`,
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
