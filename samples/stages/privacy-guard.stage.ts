import { homedir } from "node:os";
import type { Stage, StageOptions, StageResult } from "am-i-done";

/**
 * A commit that carries the author's account name or home directory (a pasted stack trace, a
 * logged absolute path, a config copied from a laptop) publishes who and where, and it stays in
 * history after the line is deleted. The stage reads the name from the environment and the home
 * directory from the OS when it runs, so this file holds neither and can never match itself.
 *
 * In `pre-commit` mode only the added lines of the staged diff are checked: a commit that removes
 * a leak must be able to land. Any other mode checks every tracked file. It does not look at commit
 * messages, binary files, or names other than the current account's (a collaborator's path in a
 * transcript passes). A very short or generic name (`root`, two letters) is ignored, because it
 * would match ordinary words.
 */

interface Hit {
  file: string;
  line: number;
}

const quoteRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Terms to look for: the account name (`USER`, `LOGNAME`) and the home directory. */
function terms(env: StageOptions["env"]): string[] {
  const found = [env["USER"], env["LOGNAME"], env["HOME"] || homedir()];
  const usable = found.filter((term): term is string => term !== undefined && term.length > 2 && term !== "root");
  return [...new Set(usable)];
}

async function git(root: string, env: StageOptions["env"], args: string[]): Promise<{ code: number; out: string }> {
  const child = Bun.spawn(["git", ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { code, out };
}

/** The `+` lines of a zero-context diff, with the file and line each lands on. */
function addedLines(diff: string): { file: string; line: number; text: string }[] {
  const added: { file: string; line: number; text: string }[] = [];
  let file = "";
  let line = 0;
  for (const row of diff.split("\n")) {
    const header = /^\+\+\+ b\/(.*)$/.exec(row);
    const hunk = /^@@ -\S+ \+(\d+)/.exec(row);
    if (header?.[1] !== undefined) file = header[1];
    else if (hunk?.[1] !== undefined) line = Number(hunk[1]);
    else if (row.startsWith("+") && !row.startsWith("+++")) added.push({ file, line: line++, text: row.slice(1) });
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
    const diff = await git(root, env, ["diff", "--cached", "-U0", "--no-color", "--diff-filter=d"]);
    return diff.code === 0 ? { lines: addedLines(diff.out) } : { lines: [], error: "git diff --cached failed" };
  }
  const grep = await git(root, env, ["grep", "-n", "-I", "-F", ...words.flatMap((word) => ["-e", word])]);
  // Exit 1 means no match; anything above that is git failing.
  return grep.code <= 1 ? { lines: grepLines(grep.out) } : { lines: [], error: "git grep failed" };
}

export default {
  id: "privacy-guard",
  description: "no account name or home directory in committed lines",
  phase: "check",
  reads: ["*"],
  command: async (options: StageOptions): Promise<StageResult> => {
    const words = terms(options.env);
    if (words.length === 0) return { success: true, output: "no account name to look for" };
    // A name must stand alone: `dev` is not a hit inside `device`.
    const pattern = new RegExp(`(?<![A-Za-z0-9_])(?:${words.map(quoteRegex).join("|")})(?![A-Za-z0-9_])`);
    const { lines, error } = await candidates(options, words);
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
