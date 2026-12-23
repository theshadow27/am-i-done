import type { Stage, StageOptions, StageResult } from "am-i-done";

/**
 * Git keeps every version of a file forever, so one committed video or a 40 MB export makes every
 * later clone slower and cannot be undone by deleting the file. Large and binary files belong in
 * Git LFS, where history holds a small pointer.
 *
 * In `pre-commit` mode only staged files are checked, otherwise every tracked file; in a project below
 * the top of its repository, only files under the project. A file passes when `git check-attr` says
 * its filter is `lfs`. The size cap and the extension list are constants below: edit them. The stage
 * does not inspect content (a PNG renamed `.dat` passes) and cannot tell whether a path was LFS-tracked when an older commit added it.
 */

const MAX_BYTES = 512 * 1024;

const BINARY = new Set(
  (
    "png jpg jpeg gif webp bmp tiff ico heic psd zip tar gz tgz bz2 xz 7z rar jar pdf " +
    "mp3 wav flac ogg m4a mp4 mov avi mkv webm"
  ).split(" "),
);

interface Entry {
  path: string;
  size: number;
}

interface Offender extends Entry {
  reason: string;
}

async function git(root: string, env: StageOptions["env"], args: string[], stdin = ""): Promise<string> {
  const child = Bun.spawn(["git", ...args], {
    cwd: root,
    env,
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error(`git ${args[0]} failed (${code})`);
  return out;
}

/** What git needs to read the index the commit is made from: a temporary one before `git commit -a`, `-p` or `-- <path>`. */
const committing = ({ env, indexFile }: StageOptions): StageOptions["env"] =>
  indexFile === undefined ? env : { ...env, GIT_INDEX_FILE: indexFile };

const extension = (path: string): string => path.slice(path.lastIndexOf(".") + 1).toLowerCase();

/** The reason a file is too much for plain git, or `undefined` when it is fine. */
function reason({ path, size }: Entry): string | undefined {
  if (size > MAX_BYTES) return `${Math.ceil(size / 1024)} KB, over the ${MAX_BYTES / 1024} KB cap`;
  return BINARY.has(extension(path)) ? "binary type" : undefined;
}

/** Tracked (or staged) files with the size of their blob in the index. */
async function entries({ root, env, mode }: Pick<StageOptions, "root" | "env" | "mode">): Promise<Entry[]> {
  // `--relative`: `git diff` names files from the top of the repository, `git ls-files` from `root`.
  const diff = ["diff", "--cached", "--name-only", "--relative", "-z", "--diff-filter=ACMR"];
  const staged = mode === "pre-commit" ? new Set((await git(root, env, diff)).split("\0")) : undefined;
  const listed = (await git(root, env, ["ls-files", "-s", "-z"])).split("\0").flatMap((record) => {
    const match = /^\d+ ([0-9a-f]+) \d\t(.*)$/s.exec(record);
    const path = match?.[2];
    return match?.[1] !== undefined && path !== undefined && (!staged || staged.has(path))
      ? [{ oid: match[1], path }]
      : [];
  });
  const sizes = new Map<string, number>();
  const sized = await git(
    root,
    env,
    ["cat-file", "--batch-check=%(objectname) %(objectsize)"],
    listed.map((e) => e.oid).join("\n"),
  );
  for (const line of sized.split("\n")) {
    const [oid, size] = line.split(" ");
    if (oid !== undefined && size !== undefined) sizes.set(oid, Number(size));
  }
  return listed.map(({ oid, path }) => ({ path, size: sizes.get(oid) ?? 0 }));
}

/** Paths whose `filter` attribute is `lfs`, by the `.gitattributes` in the index: an unstaged one is not committed. */
async function lfsPaths(root: string, env: StageOptions["env"], paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const fields = (await git(root, env, ["check-attr", "--cached", "filter", "--stdin", "-z"], paths.join("\0"))).split(
    "\0",
  );
  const lfs = new Set<string>();
  for (let i = 0; i + 2 < fields.length; i += 3) if (fields[i + 2] === "lfs") lfs.add(fields[i] ?? "");
  return lfs;
}

export default {
  id: "no-large-files",
  description: "large or binary files are stored with Git LFS",
  phase: "check",
  reads: ["*"],
  command: async (options: StageOptions): Promise<StageResult> => {
    const { root, mode } = options;
    const env = committing(options);
    const suspects = (await entries({ root, env, mode })).flatMap((entry) => {
      const why = reason(entry);
      return why === undefined ? [] : [{ ...entry, reason: why }];
    });
    const lfs = await lfsPaths(
      root,
      env,
      suspects.map((s) => s.path),
    );
    const offenders: Offender[] = suspects.filter((s) => !lfs.has(s.path));
    if (offenders.length === 0) return { success: true };
    const lines = offenders.map((o) => `${o.path}: ${o.reason}`);
    return { success: false, error: `files that should be in Git LFS:\n${lines.join("\n")}`, output: lines.join("\n") };
  },
  onFailure: [
    'Track the pattern: `git lfs track "<pattern>"`, then `git add .gitattributes <file>`.',
    "If the file was already committed, remove it from history (`git filter-repo`); a new commit keeps the old blob.",
  ],
} satisfies Stage;
