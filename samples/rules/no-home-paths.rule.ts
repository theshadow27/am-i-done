import { type Rule, type TSESTree, walk } from "am-i-done";

/**
 * A home directory is a fact about one machine. `os.homedir()`, `process.env.HOME` and literals such
 * as `"~/notes"` or `"/Users/someone/code"` make code work for one person and fail for everyone
 * else, and in a public repository a literal path also publishes a username. Take the directory
 * from configuration or an argument, and let the caller decide.
 *
 * Nothing is allowed by default. A file that really is about the machine (a setup script, an
 * installer) opts out as a whole, with a reason and an issue, on a line near its top:
 *
 *   // doing-it-wrong-ignore-file no-home-paths: installer, runs on the user's own machine (#123)
 *
 * Not caught: a path assembled at run time (`["/Users", name].join("/")`), and `/home/<word>` used
 * as a URL route, which looks the same as a Linux home directory. Suppress those like any other.
 */
const HOME_LITERAL = /(?:^|[\s=:"'(])(?:~\/|\/(?:Users|home)\/[^/\s]+)/;
const HOME_VARIABLES = new Set(["HOME", "USERPROFILE"]);

const keyName = (member: TSESTree.MemberExpression): string | undefined => {
  const { property, computed } = member;
  if (!computed && property.type === "Identifier") return property.name;
  if (computed && property.type === "Literal" && typeof property.value === "string") return property.value;
  return undefined;
};

const isProcessEnv = (node: TSESTree.Node): boolean =>
  node.type === "MemberExpression" &&
  node.object.type === "Identifier" &&
  node.object.name === "process" &&
  keyName(node) === "env";

/** `os.homedir()`, `homedir()` after a named import, `process.env.HOME`; or a home-path string. */
function isHomeSource(node: TSESTree.Node): boolean {
  switch (node.type) {
    case "CallExpression":
      return (
        (node.callee.type === "Identifier" && node.callee.name === "homedir") ||
        (node.callee.type === "MemberExpression" && keyName(node.callee) === "homedir")
      );
    case "MemberExpression":
      return isProcessEnv(node.object) && HOME_VARIABLES.has(keyName(node) ?? "");
    case "Literal":
      return typeof node.value === "string" && HOME_LITERAL.test(node.value);
    case "TemplateElement":
      return HOME_LITERAL.test(node.value.cooked ?? "");
    default:
      return false;
  }
}

export default {
  id: "no-home-paths",
  type: "check",
  category: "conventions",
  ast: true,
  scold: "A home directory is hard-coded or looked up, which ties the code to one machine.",
  guidance: [
    "Accept the directory as an argument or a config value, and let the caller supply it.",
    "Use a path relative to the project root, or to `import.meta.dir`, for files that ship with the code.",
    "If the file is about the machine by design, suppress the whole file with a reason and an issue.",
  ],
  check(ctx) {
    const lines = ctx.file.content.split("\n");
    walk(ctx.ast().program, (node) => {
      if (!isHomeSource(node)) return;
      const { line, column } = node.loc.start;
      ctx.violated(line, column + 1, (lines[line - 1] ?? "").trim());
    });
    return ctx.checked();
  },
} satisfies Rule;
