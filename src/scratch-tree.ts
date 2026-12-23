import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import { gitIn, gitlessEnv } from "./fingerprint.js";
import { spawnCaptured } from "./spawn.js";
import { ROOT_PREFIX, type TmpScope } from "./tmp.js";

/**
 * Another commit of this repository, checked out in a git worktree under the temp root.
 *
 * git keeps a list of worktrees inside the repository, which outlives the temp directory. So the
 * entry is taken off the list first, before the slower removal of the files, and an entry left by a
 * run that was killed outright is taken off by the next one.
 */

const PREFIX = "fail-first-";
const NAME = "fail-first";

/** How long an interrupted command gets to stop: well under the runner's own grace, to leave time to clean up. */
export const INTERRUPT_GRACE_MS = 500;

/** Run `argv` to the end, whatever its exit code. Throws if it was interrupted or never started. */
export async function run(
  argv: readonly string[],
  cwd: string,
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<{ ok: boolean; output: string }> {
  // PWD: a program that reads it instead of asking the system would find the tree it was started from.
  const r = await spawnCaptured(argv, { cwd, env: { ...env, PWD: cwd }, signal, graceMs: INTERRUPT_GRACE_MS });
  if (r.aborted) throw new Error("interrupted");
  if (r.error !== undefined) throw new Error(`could not start ${argv[0]}: ${r.error}`);
  return { ok: r.code === 0, output: r.output.trim() };
}

/** Take entries whose temp directory is gone off the repository's list of worktrees. */
export function sweepScratchTrees(root: string): string[] {
  const git = gitIn(root);
  const listed = (git.run(["worktree", "list", "--porcelain"]) ?? "").matchAll(/^worktree (.+)$/gm);
  return [...listed].flatMap(([, path = ""]) => {
    const holder = dirname(path);
    const ours =
      basename(path) === NAME &&
      basename(holder).startsWith(PREFIX) &&
      basename(dirname(holder)).startsWith(ROOT_PREFIX);
    // The directory around the tree is made before git hears of it and removed after git forgets
    // it, so while a run is alive it is there.
    if (!ours || existsSync(holder)) return [];
    git.run(["worktree", "remove", "--force", "--force", path]);
    return [path];
  });
}

const inside = (tree: string, path: string): boolean => path === tree || path.startsWith(tree + sep);

/**
 * Remove the commit's symlinks that lead out of the tree, so that nothing written through one (an
 * install into a linked folder, say) lands in somebody's files.
 */
function cutOutwardLinks(tree: string): void {
  const entries = (gitIn(tree).run(["ls-files", "-s", "-z"]) ?? "").split("\0");
  for (const entry of entries.filter((e) => e.startsWith("120000 "))) {
    const link = join(tree, entry.slice(entry.indexOf("\t") + 1));
    // A link to nothing is judged by what it says: writing through it would create its target.
    const target = existsSync(link) ? realpathSync(link) : resolve(dirname(link), readlinkSync(link));
    if (!inside(tree, target)) rmSync(link);
  }
}

/**
 * Make `dir` a real directory of `tree`, replacing whatever the commit has in its way: git tracks
 * nothing below a symlink, so where the change has a directory, a link there is the older state.
 */
export function ownDirectory(tree: string, dir: string): void {
  let at = tree;
  for (const part of relative(tree, dir).split(sep).filter(Boolean)) {
    at = join(at, part);
    if (lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) continue;
    rmSync(at, { force: true });
    mkdirSync(at);
  }
}

async function gitOrThrow(cwd: string, args: string[], commit: string, signal: AbortSignal): Promise<void> {
  // No hooks: a post-checkout hook is for the developer's own checkouts.
  const r = await run(["git", "-c", "core.hooksPath=/dev/null", ...args], cwd, gitlessEnv(), signal);
  if (!r.ok) throw new Error(`could not check out ${commit}:\n${r.output}`);
}

/**
 * Undo whatever ran in the tree: back to `commit`, with only the installed dependencies kept. A
 * detached checkout, not a reset, which would move a branch if something had switched to one.
 */
export async function restoreTree(tree: string, commit: string, signal: AbortSignal): Promise<void> {
  await gitOrThrow(tree, ["checkout", "--force", "--detach", commit], commit, signal);
  await gitOrThrow(tree, ["clean", "-ffdx", "--exclude=node_modules"], commit, signal);
  cutOutwardLinks(tree);
}

/** Check `commit` out for as long as `scope` lasts, and return where. */
export async function scratchTree(scope: TmpScope, root: string, commit: string, signal: AbortSignal): Promise<string> {
  const path = join(scope.dir(PREFIX), NAME);
  sweepScratchTrees(root);
  scope.defer(() => {
    // A rename is instant however large the tree is, and git forgets a tree that is not there.
    if (existsSync(path)) renameSync(path, `${path}.removed`);
    gitIn(root).run(["worktree", "remove", "--force", "--force", path]);
  });
  await gitOrThrow(root, ["worktree", "add", "--detach", path, commit], commit, signal);
  cutOutwardLinks(path);
  return path;
}
