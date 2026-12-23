import type { Stage, StageOptions, StageResult } from "am-i-done";

/**
 * A conflict resolved in a hurry, or by a tool that ran `git add -A`, gets committed with git's
 * markers still in it. In code the type check stops it. In Markdown, in a comment or in a file no
 * tool parses, nothing does: the text is valid, and every other stage passes.
 *
 * A pattern anchored to the start of the line is not enough, because a formatter that runs before
 * anyone looks moves the markers. It indents them under a list item, puts them behind a quote's `>`
 * or in a table cell, joins them to the line before, and spaces a closing marker in Markdown out to
 * `> > > > > > > branch`, which is a quote seven levels deep. This stage finds those too, and runs
 * before the built-in formatter and linters.
 *
 * Every tracked text file under the project is checked, whatever its type. In `pre-commit` mode the
 * text is what the commit will hold, not what is on disk. A line of `=======` is never reported: it
 * underlines a Markdown heading, and git writes it only between markers that are reported. So a
 * conflict of which only that line is left passes. A marker straight after a quote mark or backtick is
 * someone writing about markers, and passes. Markers of another length (`conflict-marker-size` in
 * .gitattributes) are not seen.
 *
 * A file that must hold markers (a fixture, a tutorial) is named in ALLOWED with the reason. An
 * entry that lets nothing through fails the stage, so the list cannot outlive its files.
 */

/** Path or glob, from the project's root, to why it may hold conflict markers. */
const ALLOWED: Record<string, string> = {};

// Built, not written out, so that this file does not hold what it looks for.
const LITERALS = ["<".repeat(7), "|".repeat(7), ">".repeat(7), "> ".repeat(7)].map((marker) => marker.trimEnd());

const OURS = /(?<![<"'`])<{7} /;
const THEIRS = /(?<![>"'`])>{7} /;
/** The line diff3 and zdiff3 put above the common ancestor. One that also ends in `|` is a table row of empty cells. */
const BASE = /^[\s>*+-]*\|{7} (?!.*\|\s*$)/;
const SPACED_THEIRS = /^\s*(?:> ){7}/;
const MARKDOWN = /\.(?:md|mdx|markdown)$/i;

const isMarker = (file: string, text: string): boolean =>
  OURS.test(text) || THEIRS.test(text) || BASE.test(text) || (MARKDOWN.test(file) && SPACED_THEIRS.test(text));

interface Hit {
  file: string;
  line: number;
  text: string;
}

/** The conflict markers in the tracked files, or in pre-commit mode in the index the commit is made from. */
async function markers({ root, env, mode, indexFile }: StageOptions): Promise<Hit[] | undefined> {
  const committing = mode === "pre-commit";
  const child = Bun.spawn(
    [
      "git",
      // Settings a person may have for their own reading, which would change what is parsed below.
      ...["-c", "grep.fullName=false", "-c", "grep.column=false"],
      ...["grep", "-n", "-z", "-F", "--no-color"],
      // `--text`: a lockfile marked `-diff` or `binary` in .gitattributes counts as binary otherwise.
      "--text",
      ...(committing ? ["--cached"] : []),
      ...LITERALS.flatMap((marker) => ["-e", marker]),
    ],
    {
      cwd: root,
      // Before `git commit -a` or `-- <path>` the commit is made from a temporary index.
      env: committing && indexFile !== undefined ? { ...env, GIT_INDEX_FILE: indexFile } : env,
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  // Exit 1 means no match; anything above that is git failing.
  if (code > 1) return undefined;
  return out.split("\n").flatMap((row) => {
    const [, file, line, text] = /^([^\0]+)\0(\d+)[\0:](.*)$/s.exec(row) ?? [];
    if (file === undefined || text === undefined || !isMarker(file, text)) return [];
    return [{ file, line: Number(line), text: text.trim().slice(0, 60) }];
  });
}

/** The stage, for a project in which the files `allowed` names may hold markers. */
export const conflictMarkersStage = (allowed: Record<string, string>) =>
  ({
    id: "conflict-markers",
    description: "no merge conflict marker is left in a tracked file",
    phase: "check",
    reads: ["*"],
    // A formatter would move the markers around and hide the conflict from git's own tools.
    before: ["lint", "bun-lint", "bun-fmt"],
    command: async (options: StageOptions): Promise<StageResult> => {
      const found = await markers(options);
      if (found === undefined) return { success: false, error: "git grep failed, so no file was checked" };
      const allow = Object.entries(allowed).map(([path, reason]) => {
        const glob = new Bun.Glob(path);
        // By name first: in a glob, the brackets of `[id].md` are a set of letters.
        return { path, reason, covers: ({ file }: Hit) => file === path || glob.match(file) };
      });
      const wrong = [
        ...found
          .filter((hit) => !allow.some((a) => a.covers(hit)))
          .map((hit) => `${hit.file}:${hit.line}: ${hit.text}`),
        ...allow
          .filter((a) => a.reason.trim() === "")
          .map((a) => `allowed "${a.path}": say why it may hold conflict markers`),
        ...allow
          .filter((a) => !found.some(a.covers))
          .map((a) => `allowed "${a.path}": no conflict marker there, so remove the entry`),
      ];
      if (wrong.length === 0) return { success: true };
      return { success: false, error: `conflict markers:\n${wrong.join("\n")}`, output: wrong.join("\n") };
    },
    onFailure: [
      "Finish the merge: keep the right text from both sides and delete the marker lines, the `=======` one too.",
      "If a formatter has already run, compare with both sides (`git show <commit>:<file>`): it may have moved lines.",
      "A file that must hold markers goes in the stage's allow-list, by path, with the reason.",
    ],
  }) satisfies Stage;

export default conflictMarkersStage(ALLOWED);
