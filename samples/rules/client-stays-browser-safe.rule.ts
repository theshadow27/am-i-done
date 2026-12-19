import { builtinModules } from "node:module";

import type { Rule, TSESTree } from "am-i-done";
import { walk } from "am-i-done";

/**
 * Edit this list: the folders whose code is bundled for the browser.
 */
const BROWSER_FOLDERS = ["packages/web", "src/client"];

/** Only script files are read: a README or a stylesheet in a browser folder is not code to parse. */
const SCRIPTS = "*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
const BROWSER_GLOBS = BROWSER_FOLDERS.map((folder) => `${folder}/**/${SCRIPTS}`);

/**
 * Node's built-in modules by their bare names, minus the ones that are also npm packages bundlers
 * resolve for the browser (`events`, `url`, `util`, `buffer`, ...), where a bare import is
 * usually the package. With a `node:` prefix every one of them is flagged.
 */
const BROWSER_PACKAGES = new Set([
  "assert",
  "buffer",
  "console",
  "constants",
  "events",
  "process",
  "punycode",
  "querystring",
  "string_decoder",
  "timers",
  "url",
  "util",
]);
const SERVER_ONLY = new Set([
  "bun",
  ...builtinModules.filter((name) => !name.startsWith("_") && !BROWSER_PACKAGES.has(name.split("/")[0] ?? name)),
]);
const isServerOnly = (specifier: string): boolean =>
  specifier.startsWith("node:") || specifier.startsWith("bun:") || SERVER_ONLY.has(specifier);

/**
 * A bundler treats `import "node:fs"` and `process.env.X` in client code as valid, so the build
 * passes, and the page fails when it loads: the module is missing, or `process` is not defined.
 * Nothing in the type checker or the build flags it, and a unit test running under Bun never sees
 * it, because Bun has both. Client code gets its configuration passed in, or from what the bundler
 * inlines at build time.
 *
 * Deliberately not caught: bare `events`, `url`, `util`, `buffer`, `assert`, `process` and a few
 * other built-in names that bundlers also resolve to browser packages (spelled `node:events` they are
 * flagged); only script files (ts, js and their variants) in the folders are read; `import type` (erased, never loaded), `import.meta.env`, a server-only
 * module reached through a shared file that is outside the browser folders (the rule reads each
 * file's own imports, it does not follow the graph), and `process.env` reached through an alias.
 */
export default {
  id: "client-stays-browser-safe",
  type: "check",
  category: "architecture",
  ast: true,
  files: BROWSER_GLOBS,
  tests: "exclude",
  scold: "Browser code imports a server-only module or reads process.env; it builds, then fails in the browser.",
  guidance: [
    "Move the server-only work behind a function or an HTTP call that the server answers, and import that.",
    "Pass configuration into client code as an argument, or use a value the bundler inlines at build time.",
    "A type needed from a server file can come in with `import type`, which is erased.",
    `If a folder is not bundled for the browser, take it out of BROWSER_FOLDERS (${BROWSER_FOLDERS.join(", ")}).`,
  ],
  anchors: [(files) => [...files.keys()].some((path) => BROWSER_GLOBS.some((glob) => new Bun.Glob(glob).match(path)))],
  check(ctx) {
    const { program } = ctx.ast();
    const report = (node: TSESTree.Node, what: string) => {
      const start = node.loc.start;
      ctx.violated(start.line, start.column + 1, what);
    };
    walk(program, (node) => {
      const specifier = loadedSpecifier(node);
      if (specifier !== undefined && isServerOnly(specifier)) report(node, `imports "${specifier}"`);
      if (isProcessEnv(node)) report(node, "reads process.env");
    });
    return ctx.checked();
  },
} satisfies Rule;

/** The module a node loads at run time; undefined for anything else, and for type-only forms. */
function loadedSpecifier(node: TSESTree.Node): string | undefined {
  switch (node.type) {
    case "ImportDeclaration":
      return node.importKind === "type" ? undefined : String(node.source.value);
    case "ExportNamedDeclaration":
    case "ExportAllDeclaration":
      return node.exportKind === "type" || node.source === null ? undefined : String(node.source.value);
    case "ImportExpression":
      return node.source.type === "Literal" ? String(node.source.value) : undefined;
    case "CallExpression": {
      const [arg] = node.arguments;
      const isRequire = node.callee.type === "Identifier" && node.callee.name === "require";
      return isRequire && arg?.type === "Literal" && typeof arg.value === "string" ? arg.value : undefined;
    }
    default:
      return undefined;
  }
}

function isProcessEnv(node: TSESTree.Node): boolean {
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    node.object.name === "process" &&
    node.property.type === "Identifier" &&
    node.property.name === "env"
  );
}
