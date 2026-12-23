import type { Rule } from "am-i-done";

/** `uses:` as a key, in block or flow style, and what follows it. */
const USES = /(?:^|[\s{,-])(["']?)uses\1\s*:\s*(["']?)([^\s"',}]*)\2(.*)$/;
/** A commit, or an image digest. A tag or a branch is whatever its owner last pointed it at. */
const PINNED = /@(?:[0-9a-f]{40}|sha256:[0-9a-f]{64})$/;
const VERSION_COMMENT = /\s#\s*v?\d/;

const MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const INSTALL = new Set(["install", "i", "add"]);
const GLOBAL = new Set(["-g", "--global", "--location=global", "global"]);
const EXACT = /^(?:@[^@/]+\/)?[^@/]+@\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
/** A file already on the runner: the step that fetched it is the one that has to check it. */
const LOCAL_PATH = /^[.~$/][^/]*\//;

/**
 * A workflow runs with this repository's permissions, and the release one can publish. An action
 * named by tag, or a tool installed at whatever version is newest, lets whoever controls that
 * upstream run code here without a change to this tree. So an action names a commit (with its
 * version in a comment, for people and for Dependabot, which updates both), and a global install
 * names an exact version.
 *
 * It reads lines, not YAML, so it can point at one. Left alone: actions in this repository (`./`),
 * step names, and tools fetched another way (`npx`, `curl`, another language's package manager).
 * Write a flag's value with `=`, or it reads as a package.
 *
 * It is here to catch a slip, not someone hiding an install, and it is not worth a shell parser. Missed:
 * `--global=true`, a command folded over several lines (`run: >`), one after a single `&` or a quoted
 * `#`, `npm update -g`, and an install that names no package. Reported though pinned: an install
 * followed by a redirection (`2>&1`), or inside braces (`{ run: ... }`).
 */
export default {
  id: "workflows-are-pinned",
  type: "check",
  category: "config",
  files: [
    ".github/workflows/*.{yml,yaml}",
    ".github/actions/**/action.{yml,yaml}",
    "templates/workflows/**/*.{yml,yaml}",
  ],
  scold: "A workflow runs code that its upstream can replace.",
  guidance: [
    "Name the commit, and the version in a comment: `uses: owner/action@<40-character sha> # v1.2.3`.",
    "Find it with `gh api repos/<owner>/<action>/commits/<tag> --jq .sha`.",
    "Install a global tool at an exact version: `npm install -g tool@1.2.3`.",
  ],
  check(ctx) {
    const lines = ctx.file.content.split("\n");
    lines.forEach((text, i) => {
      if (/^\s*#/.test(text)) return;
      const [, , , target = "", rest = ""] = USES.exec(text) ?? [];
      const used = USES.test(text) && !target.startsWith("./");
      if (used && !(PINNED.test(target) && VERSION_COMMENT.test(rest)))
        ctx.violated(i + 1, text.indexOf("uses") + 1, text.trim());
    });
    for (const { line, text } of commands(lines)) if (installsUnpinned(text)) ctx.violated(line, 1, text.trim());
    return ctx.checked();
  },
} satisfies Rule;

/** The shell commands in the file, each at the line it starts on, with `\` continuations joined. */
function commands(lines: readonly string[]): { line: number; text: string }[] {
  const joined: { line: number; text: string }[] = [];
  let open = false;
  lines.forEach((raw, i) => {
    const text = raw.replace(/(?:^|\s)#.*$/, "");
    const continues = text.endsWith("\\");
    const part = continues ? text.slice(0, -1) : text;
    const last = joined.at(-1);
    if (open && last !== undefined) last.text += ` ${part.trim()}`;
    else if (!/^\s*(?:-\s+)?name:/.test(text)) joined.push({ line: i + 1, text: part });
    open = continues;
  });
  return joined.flatMap(({ line, text }) => text.split(/&&|\|\||[;|]/).map((command) => ({ line, text: command })));
}

function installsUnpinned(command: string): boolean {
  // An expression is one word to the shell, whatever spaces it is written with.
  const words = command
    .replace(/\$\{\{.*?\}\}/g, "$expression")
    .replace(/["'`()]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const at = words.findIndex((word) => MANAGERS.has(word));
  const args = at === -1 ? [] : words.slice(at + 1);
  const [verb = "", ...packages] = args.filter((arg) => !arg.startsWith("-") && !GLOBAL.has(arg));
  if (!INSTALL.has(verb) || !args.some((arg) => GLOBAL.has(arg))) return false;
  return packages.some((name) => !EXACT.test(name) && !LOCAL_PATH.test(name));
}
