import type { Rule } from "am-i-done";

/** A commit, or an image digest. A tag or a branch is whatever its owner last pointed it at. */
const PINNED = /@(?:[0-9a-f]{40}|sha256:[0-9a-f]{64})$/;
/** After the value, and any other keys of a flow-style step. */
const VERSION_COMMENT = /^[^#]*\s#\s*v?\d/;

const MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** `-g`, alone or among other short flags; `--global` and `--location=global`, shortened too; `yarn global`. */
const GLOBAL = /^(?:-[a-z]*g[a-z]*|--glo.*|--loc[a-z]*=global|global)$/i;
/** With a global flag, these install nothing. */
const HARMLESS = new Set([
  "ls",
  "list",
  "pm",
  "root",
  "prefix",
  "bin",
  "dir",
  "config",
  "run",
  "uninstall",
  "remove",
  "rm",
]);
const INSTALL = new Set(["install", "i", "add"]);
const EXACT = /^(?:@[^@/]+\/)?[^@/]+@\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
/** A file or directory already on the runner: the step that fetched it is the one that has to check it. */
const LOCAL_FILE = /^(?:\.|(?:\.{0,2}|~)\/.*|\$(?:\w+|\{\w+\})\/.*\.tgz)$/;

/**
 * A workflow runs with this repository's permissions, and the release one can publish. An action
 * named by tag, or a tool installed at whatever version is newest, lets whoever controls that
 * upstream run code here without a change to this tree. So an action names a commit (with its
 * version in a comment, for people and for Dependabot, which updates both), and a global install
 * names an exact version.
 *
 * It does not try to understand every shell command. One that names a package manager and a global
 * flag passes in a form it can read (see the guidance) or when its verb installs nothing. Anything
 * else is reported, aliases such as `npm up` included: a false alarm costs a rewrite, and a miss
 * costs the release. It is here to catch a slip, not someone hiding an install from it.
 *
 * Left alone: actions in this repository (`./`), and tools fetched another way (`npx`, `curl`,
 * another language's package manager).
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
  scold: "A workflow runs code that its upstream can replace, or a global install this rule cannot read.",
  guidance: [
    "Name the commit, and the version in a comment: `uses: owner/action@<40-character sha> # v1.2.3`.",
    "Find it with `gh api repos/<owner>/<action>/commits/<tag> --jq .sha`.",
    "Install a global tool as `npm install -g tool@1.2.3`: the verb `install`, `i` or `add`, and exact versions.",
    "Write an option's value with `=`: `--loglevel=error`, not `--loglevel error`.",
  ],
  check(ctx) {
    const { content } = ctx.file;
    // Offsets hold, and a commented-out step is not taken for the live one below it.
    const live = content.replace(/^[ \t]*#.*$/gm, (comment) => " ".repeat(comment.length));
    const find = locator(live);
    const report = (offset: number, snippet: string) => {
      const before = live.slice(0, offset).split("\n");
      ctx.violated(before.length, (before.at(-1) ?? "").length + 1, snippet);
    };
    for (const [key, value] of strings(Bun.YAML.parse(content))) {
      if (key === "uses" && !value.startsWith("./")) {
        const offset = find(value);
        const rest = live.slice(offset + value.length).split("\n", 1)[0] ?? "";
        if (!PINNED.test(value) || !VERSION_COMMENT.test(rest)) report(offset, `uses: ${value}`);
      }
      if (key !== "run") continue;
      for (const line of value.replace(/\\\n/g, " ").split("\n")) {
        const offset = find(line);
        for (const command of commands(line)) if (!readable(command)) report(offset, command.join(" "));
      }
    }
    return ctx.checked();
  },
} satisfies Rule;

/** Every string in the document with the key it is under, in order. */
function strings(node: unknown, key = ""): [key: string, value: string][] {
  if (typeof node === "string") return [[key, node]];
  if (typeof node !== "object" || node === null) return [];
  return Object.entries(node).flatMap(([name, value]) => strings(value, name));
}

/**
 * Finds where a parsed value was written, whatever line breaks YAML folded, each search going on from
 * the last so that a repeated step is found at its own line. Text YAML unescaped is not found: 0.
 */
function locator(text: string): (value: string) => number {
  let from = 0;
  return (value) => {
    const words = value.trim().split(/\s+/);
    const written = new RegExp(words.map((word) => RegExp.escape(word)).join("[\\s\\\\]+"), "g");
    written.lastIndex = from;
    const at = written.exec(text)?.index;
    if (at === undefined) return 0;
    from = at + 1;
    return at;
  };
}

/**
 * The commands on a line of shell, as words, without quotes or redirections. A comment counts as one
 * more command: telling a comment from a quoted `#` takes a parser, and cutting there hides the rest.
 */
function commands(line: string): string[][] {
  return line
    .replace(/\$\{\{.*?\}\}/g, "$expression") // one word to the shell, whatever spaces it is written with
    .replace(/\s(?:&>|\d*[<>])>?\s*(?:&\d|[^\s;&|]+)/g, " ")
    .replace(/["'`()]/g, " ")
    .replace(/\s--registry\s+/g, " --registry=")
    .replace(/\byarn\s+global\s/g, "yarn --global ") // anywhere else, the word may be a package
    .split(/[;&|]+|(?:^|\s)#/)
    .map((command) => command.split(/\s+/).filter(Boolean));
}

/** Whether a command installs nothing globally, or only what it pins. */
function readable(words: readonly string[]): boolean {
  const at = words.findIndex((word) => MANAGERS.has(word));
  const args = words.slice(at + 1);
  if (at === -1 || !args.some((arg) => GLOBAL.test(arg))) return true;
  const [verb = "", ...packages] = args.filter((arg) => !arg.startsWith("-"));
  if (HARMLESS.has(verb)) return true;
  if (!INSTALL.has(verb) || packages.length === 0) return false;
  return packages.every((name) => EXACT.test(name) || LOCAL_FILE.test(name));
}
