// doing-it-wrong-ignore-file no-home-paths: this stage exists to find the current machine's home directory, see https://github.com/theshadow27/am-i-done/blob/main/samples/README.md
import { homedir } from "node:os";
import { basename, posix } from "node:path";

import type { Stage, StageOptions, StageResult } from "am-i-done";

/**
 * A commit that carries the author's account name or home directory (a pasted stack trace, a
 * logged absolute path, a config copied from a laptop) publishes who and where, and it stays in
 * history after the line is deleted. The stage reads the name from the environment and the home
 * directory from the OS when it runs, so this file holds neither and can never match itself.
 *
 * In `pre-commit` mode only the added lines of the staged diff are checked: a commit that removes
 * a leak must be able to land. The whole commit is checked, also when the project is in a directory
 * below the top of its repository: the commit is what gets published. A file outside the project is
 * reported as `../file`. Any other mode checks every tracked file under the project. It never runs
 * in CI: a CI checkout is not anyone's machine, and its account (`runner`) is shared by every
 * project. It does not look at commit messages, binary files, or names other than the current account's (a
 * collaborator's path in a transcript passes). A very short name (two letters) or a generic account
 * name (GENERIC below: `root`, `node`, `ubuntu`, ...) is ignored, because it would match ordinary
 * code in a container or a fresh VM.
 */

interface Hit {
  file: string;
  line: number;
}

/** Accounts that belong to no one: CI runners, container images, fresh VMs. */
const GENERIC = new Set([
  "root",
  "runner",
  "node",
  "ubuntu",
  "user",
  "users",
  "admin",
  "administrator",
  "vscode",
  "codespace",
  "default",
  "app",
  "ec2-user",
  "debian",
  "vagrant",
  "bun",
  "build",
  "docker",
]);

const quoteRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Terms to look for: the account name (`USER`, `LOGNAME`) and the home directory, unless generic. */
function terms(env: StageOptions["env"]): string[] {
  const found = [env["USER"], env["LOGNAME"], env["HOME"] || homedir()];
  const usable = found.filter(
    (term): term is string => term !== undefined && term.length > 2 && !GENERIC.has(basename(term).toLowerCase()),
  );
  return [...new Set(usable)];
}

/**
 * What finds the current account's name or home directory in a line, or `undefined` when neither is anyone's.
 * A name must stand alone: `dev` is not a hit inside `device`.
 */
export function accountPattern(env: StageOptions["env"]): RegExp | undefined {
  const words = terms(env);
  if (words.length === 0) return undefined;
  return new RegExp(`(?<![A-Za-z0-9_])(?:${words.map(quoteRegex).join("|")})(?![A-Za-z0-9_])`);
}

/** What git needs to read the index the commit is made from: a temporary one before `git commit -a`, `-p` or `-- <path>`. */
const committing = ({ env, indexFile }: StageOptions): StageOptions["env"] =>
  indexFile === undefined ? env : { ...env, GIT_INDEX_FILE: indexFile };

/**
 * What a person may have set for their own reading, and would change what is parsed here: names from the
 * top of the repository, a column after the line number, and `é.txt` written as `"\303\251.txt"`.
 */
const PLAIN = ["core.quotePath=false", "grep.fullName=false", "grep.column=false"].flatMap((set) => ["-c", set]);

async function git(root: string, env: StageOptions["env"], args: string[]): Promise<{ code: number; out: string }> {
  const child = Bun.spawn(["git", ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { code, out };
}

/**
 * The `+` lines of a zero-context diff, with the file (from the top of the repository) and line each
 * lands on. Headers are read only before a file's first hunk: an added line that starts with `++ `
 * looks like one.
 */
function addedLines(diff: string): { file: string; line: number; text: string }[] {
  const added: { file: string; line: number; text: string }[] = [];
  let file = "";
  let line = 0;
  let inHunk = false;
  for (const row of diff.split("\n")) {
    // Git ends a name that has a space with a tab, and quotes one that has a quote or a control character.
    const header = inHunk ? null : /^\+\+\+ "?b\/(.*?)"?\t?$/.exec(row);
    const hunk = /^@@ -\S+ \+(\d+)/.exec(row);
    if (row.startsWith("diff --git ")) inHunk = false;
    else if (header?.[1] !== undefined) file = header[1];
    else if (hunk?.[1] !== undefined) {
      line = Number(hunk[1]);
      inHunk = true;
    } else if (inHunk && row.startsWith("+")) added.push({ file, line: line++, text: row.slice(1) });
  }
  return added;
}

/** `git grep -n` output (`file:line:text`) in the same shape. */
function grepLines(out: string): { file: string; line: number; text: string }[] {
  const found: { file: string; line: number; text: string }[] = [];
  for (const raw of out.split("\n")) {
    const match = /^(.*?):(\d+):(.*)$/.exec(raw);
    if (match) found.push({ file: match[1] ?? "", line: Number(match[2]), text: match[3] ?? "" });
  }
  return found;
}

async function candidates(
  { root, env, mode }: Pick<StageOptions, "root" | "env" | "mode">,
  words: string[],
): Promise<{ lines: ReturnType<typeof grepLines>; error?: string }> {
  if (mode === "pre-commit") {
    const diff = await git(root, env, [
      ...PLAIN,
      "diff",
      "--cached",
      "--no-relative",
      "-U0",
      "--inter-hunk-context=0",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--diff-filter=d",
    ]);
    if (diff.code !== 0) return { lines: [], error: "git diff --cached failed" };
    // The project's own directory, from the top of the repository: empty at the top.
    const prefix = (await git(root, env, ["rev-parse", "--show-prefix"])).out.replace(/\n$/, "");
    return { lines: addedLines(diff.out).map((l) => ({ ...l, file: posix.relative(prefix, l.file) })) };
  }
  const grep = await git(root, env, [
    ...PLAIN,
    "grep",
    "--no-color", // `color.ui=always` colours a pipe too, and no line would be recognised
    "-n",
    "-I",
    "-F",
    ...words.flatMap((word) => ["-e", word]),
  ]);
  // Exit 1 means no match; anything above that is git failing.
  return grep.code <= 1 ? { lines: grepLines(grep.out) } : { lines: [], error: "git grep failed" };
}

export default {
  id: "privacy-guard",
  description: "no account name or home directory in the tree (added lines, before a commit)",
  phase: "check",
  ci: false,
  reads: ["*"],
  command: async (options: StageOptions): Promise<StageResult> => {
    const pattern = accountPattern(options.env);
    if (pattern === undefined) return { success: true, output: "no account name to look for" };
    const { lines, error } = await candidates({ ...options, env: committing(options) }, terms(options.env));
    if (error !== undefined) return { success: false, error };
    const hits: Hit[] = lines.filter((entry) => pattern.test(entry.text));
    if (hits.length === 0) return { success: true };
    const where = hits.map((hit) => `${hit.file}:${hit.line}`);
    return {
      success: false,
      error: `the account name or home directory is committed at:\n${where.join("\n")}`,
      output: where.join("\n"),
    };
  },
  onFailure: [
    "Replace the path with `~/`, a relative path or a placeholder such as `/Users/someone/`.",
    "If it is already committed, rewrite the commit; deleting the line leaves it in history.",
  ],
} satisfies Stage;
