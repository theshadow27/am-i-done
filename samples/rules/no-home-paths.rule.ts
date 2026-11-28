import { type Rule, type TSESTree, walk } from "am-i-done";

/**
 * A home directory is a fact about one machine. `os.homedir()`, `process.env.HOME` and literals such
 * as `"~/notes"` or `"/Users/someone/code"` make code work for one person and fail for everyone
 * else, and in a public repository a literal path also publishes a username. Take the directory
 * from configuration or an argument, and let the caller decide.
 *
 * Nothing is allowed by default. A file that really is about the machine (a setup script, an
 * installer) opts out as a whole, with a reason and an issue, on a line near its top: a
 * `doing-it-wrong-ignore-file no-home-paths: <reason> (#<issue>)` comment, written as a line comment.
 *
 * Also caught: `Bun.env.HOME` and `const { HOME } = process.env` (or `Bun.env`), and USERPROFILE.
 * Not caught: a path assembled at run time (`["/Users", name].join("/")`), `env.HOME` after
 * `const env = process.env`, and `/home/<word>` used as a URL route, which looks the same as a
 * Linux home directory. Module specifiers are never read, so the common `~/` alias in
 * `import Button from "~/components/Button"` passes. Suppress the rest like any other.
 */
const HOME_LITERAL = /(?:^|[\s=:"'(])(?:~\/|\/(?:Users|home)\/[^/\s]+)/;
const HOME_VARIABLES = new Set(["HOME", "USERPROFILE"]);

const keyName = (member: TSESTree.MemberExpression): string | undefined => {
  const { property, computed } = member;
  if (!computed && property.type === "Identifier") return property.name;
  if (computed && property.type === "Literal" && typeof property.value === "string") return property.value;
  return undefined;
};

/** `process.env` or `Bun.env`. */
const isEnv = (node: TSESTree.Node | null): boolean =>
  node?.type === "MemberExpression" &&
  node.object.type === "Identifier" &&
  (node.object.name === "process" || node.object.name === "Bun") &&
  keyName(node) === "env";

/** The string literal or template that an import, re-export, `import()` or `require()` names. */
function isModuleSpecifier(node: TSESTree.Node): boolean {
  const owner = node.parent?.type === "TemplateLiteral" ? node.parent.parent : node.parent;
  switch (owner?.type) {
    case "ImportDeclaration":
    case "ExportNamedDeclaration":
    case "ExportAllDeclaration":
    case "ImportExpression":
      return true;
    case "CallExpression":
      return owner.callee.type === "Identifier" && owner.callee.name === "require";
    default:
      return false;
  }
}

/** `HOME` picked out of the environment: `const { HOME } = process.env`. */
function isDestructuredHome(node: TSESTree.Property): boolean {
  const pattern = node.parent;
  if (pattern?.type !== "ObjectPattern" || pattern.parent?.type !== "VariableDeclarator") return false;
  if (!isEnv(pattern.parent.init)) return false;
  const { key } = node;
  if (node.computed) return false;
  const name = key.type === "Identifier" ? key.name : key.type === "Literal" ? String(key.value) : "";
  return HOME_VARIABLES.has(name);
}

/** `os.homedir()`, `homedir()` after a named import, `process.env.HOME` read or destructured; or a home-path string. */
function isHomeSource(node: TSESTree.Node): boolean {
  switch (node.type) {
    case "CallExpression":
      return (
        (node.callee.type === "Identifier" && node.callee.name === "homedir") ||
        (node.callee.type === "MemberExpression" && keyName(node.callee) === "homedir")
      );
    case "MemberExpression":
      return isEnv(node.object) && HOME_VARIABLES.has(keyName(node) ?? "");
    case "Property":
      return isDestructuredHome(node);
    case "Literal":
      return typeof node.value === "string" && HOME_LITERAL.test(node.value) && !isModuleSpecifier(node);
    case "TemplateElement":
      return HOME_LITERAL.test(node.value.cooked ?? "") && !isModuleSpecifier(node);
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
