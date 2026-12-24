import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import { discoverSpecs, reading, unreadable } from "./discover-specs.js";
import {
  directoriesUp,
  dotenvLines,
  envLines,
  fileHash,
  type Git,
  gitIn,
  placeInRepository,
  sha,
} from "./fingerprint.js";

/**
 * The local skip: a run whose whole state matches a recent pass is not run again.
 *
 * The state is more than the source. A recorded pass is keyed on HEAD and the whole repository's
 * difference from it (tracked and untracked files git does not ignore, submodules too), and the specs
 * git does not see (`bun test` runs an ignored one all the same). What is staged counts as well: it can
 * differ under the same working tree, and a stage may check only that. So do Bun's version, the OS and
 * time zone, the context and mode, what `bun install` resolved, every root `.env*` file, the caller's
 * environment, and the date. Any change runs the gate. A pass is reused for at most
 * `max_age_minutes`, never in CI, and only when the tree did not change while it ran (a fixer
 * rewrote files): that run is not recorded.
 *
 * Not covered, by design: a hand-edited file inside node_modules (names and links are read, not
 * contents), and any other gitignored file, such as build output a stage regenerates or a helper
 * only an ignored spec imports. Nor is what a link inside a submodule, or inside another inner
 * repository, leads to outside it. Where this repository itself has a link to a directory git knows
 * nothing of, or a package linked from one, there is no state, and nothing is skipped.
 */

export const PASSES_FILE = "am-i-done-passes";
export const PASSES_KEPT = 50;

/** Fields before the path in a `git status --porcelain=v2` entry, by its kind. */
const FIELDS_BEFORE_PATH: Record<string, number> = { "1": 8, u: 10, "?": 1 };

const entry = (dir: string, name: string): string => {
  const path = join(dir, name);
  return lstatSync(path).isSymbolicLink() ? `${name}->${readlinkSync(path)}` : name;
};

/** `statSync` alone would throw on a link to itself. */
const isDirectory = (path: string): boolean => existsSync(path) && statSync(path).isDirectory();
const isLink = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

/** A changed path's content; where a link leads, for one to a directory. */
function onDisk(root: string, path: string): string {
  const full = join(root, path);
  if (isDirectory(full)) return entry(root, path);
  return reading(() => fileHash(full), unreadable("unreadable"));
}

/**
 * The working tree's difference from HEAD: every changed, deleted or untracked file git does not
 * ignore, with a hash of what is on disk now, and the same for each changed submodule and each
 * repository inside this one that is no submodule. Read from
 * `git status`, which writes nothing (a scratch-index `git add` would put every untracked file into
 * the object store on every run).
 *
 * It is the whole repository's, wherever in it `git` runs: a project below the top imports from the
 * packages beside it and shares their lockfile. git names these paths from the top.
 */
export function worktreeState(git: Git): string | undefined {
  const top = placeInRepository(git)?.top;
  const status = git.run(
    ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none", "--no-renames"],
    {
      GIT_OPTIONAL_LOCKS: "0",
    },
  );
  if (top === undefined || status === undefined) return undefined;
  const lines = status
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const fields = entry.split(" ");
      const path = fields.slice(FIELDS_BEFORE_PATH[fields[0] as string] ?? 1).join(" ");
      return { path, change: fields.slice(0, 2).join(" ") };
    })
    .map(({ path, change }) => {
      const full = join(top, path);
      // A submodule, unless a file took its place, or another repository inside this one: one path each.
      const inner = isDirectory(full) && !isLink(full);
      const state = inner ? innerRepository(full) : onDisk(top, path);
      return state === undefined ? undefined : `${change} ${path}=${state}`;
    });
  if (lines.includes(undefined)) return undefined;
  return sha([`head=${git.run(["rev-parse", "--verify", "-q", "HEAD"]) ?? "none"}`, ...lines.sort()].join("\n"));
}

/** The state of a submodule, or of another repository inside this one; `undefined` if git cannot tell. */
function innerRepository(path: string): string | undefined {
  if (!existsSync(join(path, ".git"))) return "not checked out";
  const git = gitIn(path);
  // With a broken `.git`, git answers for the repository around it, without end.
  return placeInRepository(git)?.prefix === "" ? worktreeState(git) : undefined;
}

/** What git lists of a repository, by path from its top. */
interface Listed {
  /** All that it does not ignore. */
  paths: Set<string>;
  links: string[];
  /** Submodules that are not checked out, which `git status` does not tell from those that are. */
  empty: string[];
}

/** `undefined` too where a submodule that is not checked out has files all the same: git reports none of them. */
function listed(git: Git, top: string): Listed | undefined {
  const lines = git.run(["-C", top, "ls-files", "-s", "-z", "--cached", "--others", "--exclude-standard"]);
  if (lines === undefined) return undefined;
  const paths = new Set<string>();
  const links: string[] = [];
  const empty: string[] = [];
  for (const line of lines.split("\0").filter(Boolean)) {
    // `<mode> <object> <stage><tab><path>`, and the path alone for an untracked file.
    const [, mode, tracked] = /^(\d{6}) [0-9a-f]+ \d\t(.*)$/s.exec(line) ?? [];
    const path = tracked ?? line;
    paths.add(path);
    if (mode === "160000" && isDirectory(join(top, path)) && !existsSync(join(top, path, ".git"))) {
      if (listing(join(top, path)).length > 0) return undefined;
      empty.push(path);
    }
    if ((mode === undefined || mode === "120000") && isLink(join(top, path))) links.push(path);
  }
  return { paths, links, empty };
}

/**
 * What the links lead to, of which git records only the path: a file's content as `path=hash`. A
 * directory needs none where git reports its files anyway. `undefined` for one it knows nothing of,
 * outside the repository or ignored: a change there cannot be seen without reading all of it.
 */
function behindLinks(top: string, links: readonly string[]): string[] | undefined {
  const files: string[] = [];
  for (const link of links) {
    const full = join(top, link);
    if (!isDirectory(full)) files.push(`${link}=${onDisk(top, link)}`);
    // Installed packages count by name, as everywhere: a worktree may borrow another's node_modules.
    else if (
      basename(link) !== "node_modules" &&
      !seenByGit(
        top,
        reading(() => realpathSync(full), unreadable(full)),
      )
    )
      return undefined;
  }
  return files;
}

/** Whether git reports a change in `directory`: it is in the repository, and not ignored. */
const seenByGit = (top: string, directory: string): boolean =>
  `${directory}/`.startsWith(`${top}/`) && gitIn(top).run(["check-ignore", "-q", "--", directory]) === undefined;

/** The specs `bun test` runs that git does not list, as `path=hash`: ignored, or found through a linked directory. */
const unlistedSpecs = (root: string, prefix: string, paths: ReadonlySet<string>): string[] =>
  discoverSpecs(root)
    .filter((spec) => !paths.has(prefix + spec))
    .map((spec) => `${spec}=${onDisk(root, spec)}`);

const listing = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

/** The names of what is installed in `<directory>/node_modules`, `@scope/name` for a scoped package. */
const installed = (directory: string): string[] => {
  const nm = join(directory, "node_modules");
  return listing(nm).flatMap((name) =>
    name.startsWith("@") ? listing(join(nm, name)).map((inner) => `${name}/${inner}`) : [name],
  );
};

/**
 * What `bun install` resolved, without reading every file: the root `node_modules` entries (one
 * level into `@scope/`) with link targets, and the names in Bun's `.bun` store, which carry
 * versions. Installs, upgrades and relinks change it.
 */
export function nodeModulesFingerprint(root: string): string {
  const nm = join(root, "node_modules");
  if (!existsSync(nm)) return "absent";
  const names = installed(root).map((name) => entry(nm, name));
  return sha([...names, "--", ...listing(join(nm, ".bun"))].join("\n"));
}

/**
 * Whether a package installed in one of `directories` is a link to files that are worked on where git
 * reports no change: outside the repository (`bun link`, `link:`) or ignored in it. A link that ends in a
 * `node_modules` is an install, whose name stands for it: Bun's store, its global one too, or a borrowed one.
 */
function linksOutside(top: string, directories: readonly string[], paths: ReadonlySet<string>): boolean {
  return directories.some((directory) =>
    installed(directory).some((name) => {
      const path = join(directory, "node_modules", name);
      if (!isLink(path) || !existsSync(path)) return false;
      const target = realpathSync(path);
      // A package of the workspace: git lists its files, so there is no need to ask.
      if (target.includes("/node_modules/") || paths.has(relative(top, join(target, "package.json")))) return false;
      return !seenByGit(top, target);
    }),
  );
}

/** The project's directory and those above it up to the repository's top: a workspace installs into the top one. */
export function withParents({ top, prefix }: { top: string; prefix: string }): string[] {
  const names = prefix.split("/").filter(Boolean);
  return [top, ...names.map((_, i) => join(top, ...names.slice(0, i + 1)))];
}

export interface StateInput {
  context: string;
  mode: string;
  env: Record<string, string | undefined>;
  today: string;
  /** The index a git hook's commit is made from; absent, the repository's own. */
  index?: string | undefined;
}

/** The key a pass is recorded under, or `undefined` when the state cannot be told (so the run goes ahead). */
export function stateKey(root: string, git: Git, input: StateInput): string | undefined {
  const place = placeInRepository(git);
  const tree = worktreeState(git);
  const index = input.index === undefined ? {} : { GIT_INDEX_FILE: input.index };
  const staged = git.run(["ls-files", "-s", "-z", ":/"], index);
  if (place === undefined || tree === undefined || staged === undefined) return undefined;
  // A project in a folder the repository around it ignores: git reports no change to any of it.
  if (place.prefix !== "" && git.run(["check-ignore", "-q", "."]) !== undefined) return undefined;
  const files = listed(git, place.top);
  const linked = files && behindLinks(place.top, files.links);
  if (files === undefined || linked === undefined) return undefined;
  // The isolated linker gives each package of a workspace a node_modules of its own.
  const packages = [...files.paths].filter((path) => basename(path) === "package.json");
  // Bun finds a package installed above the repository too, where git tells nothing of the lockfile.
  const above = directoriesUp(dirname(place.top)).filter((directory) => existsSync(join(directory, "node_modules")));
  const installs = [
    ...new Set([...withParents(place), ...packages.map((path) => dirname(join(place.top, path))), ...above]),
  ].filter((directory) => existsSync(join(directory, "node_modules")));
  if (linksOutside(place.top, installs, files.paths)) return undefined;
  const parts = [
    // Several projects may share a repository, and with it the file the passes are in.
    `project=${place.prefix}`,
    `tree=${tree}`,
    `staged=${sha(staged)}`,
    `links=${sha(linked.join("\n"))}`,
    `empty=${sha(files.empty.join("\n"))}`,
    `specs=${sha(unlistedSpecs(root, place.prefix, files.paths).join("\n"))}`,
    `bun=${Bun.version}`,
    `os=${process.platform}`,
    `tz=${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
    `context=${input.context}`,
    `mode=${input.mode}`,
    `node_modules=${installs.map((at) => `${at}:${nodeModulesFingerprint(at)}`).join(" ")}`,
    `above=${above.map((directory) => fileHash(join(directory, "bun.lock"))).join(" ")}`,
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
