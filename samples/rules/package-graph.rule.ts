import { posix } from "node:path";
import { type FileMeta, type Rule, type TSESTree, walk } from "am-i-done";

/**
 * In a workspace, `package.json` says what a package may use and nothing says what it may use
 * *from its neighbours*, so layering (ui never reaches into the database layer) erodes one
 * convenient import at a time until every package needs every other. This rule keeps the one
 * statement of the layering in this file: ALLOWED lists, per package, the workspace packages it may
 * import. An import outside the list is flagged at the import. A package on disk that ALLOWED does
 * not mention is flagged in its package.json, so the list cannot silently fall behind the code.
 *
 * Not caught: type-only imports (the compiler erases them, so no import specifier is seen),
 * specifiers built at run time, and entries in ALLOWED for packages that no longer exist. Packages
 * are found by the nearest package.json under `packages/`, so edit `files` if yours live elsewhere.
 */
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  "@example/app": ["@example/ui", "@example/api"],
  "@example/ui": [],
  "@example/api": ["@example/db"],
  "@example/db": [],
};

const SOURCE = "{ts,tsx,mts,cts,js,jsx,mjs,cjs}";

/** The package.json that owns `path`: the nearest one in the loaded files, walking up. */
const manifestPath = (path: string, files: ReadonlyMap<string, FileMeta>): string | undefined => {
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    const candidate = posix.join(dir, "package.json");
    if (files.has(candidate)) return candidate;
    if (dir === ".") return undefined;
  }
};

const nameOf = (manifest: FileMeta | undefined): string | undefined => {
  try {
    const { name } = JSON.parse(manifest?.content ?? "") as { name?: unknown };
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
};

/** `@scope/name/deep/path` and `name/deep/path` are both imports of the package at the front. */
const packageOf = (specifier: string): string =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

const sourceOf = (node: TSESTree.Node): TSESTree.Node | null | undefined => {
  switch (node.type) {
    case "ImportDeclaration":
    case "ExportAllDeclaration":
    case "ExportNamedDeclaration":
    case "ImportExpression":
      return node.source;
    case "CallExpression":
      return node.callee.type === "Identifier" && node.callee.name === "require" ? node.arguments[0] : undefined;
    default:
      return undefined;
  }
};

/** Where each specifier is first written, for reporting at the import. */
const importSites = (program: TSESTree.Program): Map<string, TSESTree.Node> => {
  const sites = new Map<string, TSESTree.Node>();
  walk(program, (node) => {
    const source = sourceOf(node);
    if (source?.type === "Literal" && typeof source.value === "string" && !sites.has(source.value))
      sites.set(source.value, node);
  });
  return sites;
};

export default {
  id: "package-graph",
  type: "check",
  category: "architecture",
  ast: true,
  files: ["packages/*/package.json", `packages/**/*.${SOURCE}`],
  scold: "A workspace package imports a package the package-graph allow-list does not let it use.",
  guidance: [
    "Move the shared code to a package both sides are allowed to import, rather than widening the list.",
    "If the dependency is intended, add it to ALLOWED in this rule file, so the change is reviewed as a layering decision.",
    "A package missing from ALLOWED needs an entry (an empty list if it imports nothing).",
  ],
  anchors: [(files) => [...files.keys()].some((path) => /^packages\/[^/]+\/package\.json$/.test(path))],
  check(ctx) {
    const { file, files } = ctx;
    const lines = file.content.split("\n");
    if (file.ext === "json") {
      const name = nameOf(file);
      if (name !== undefined && !(name in ALLOWED)) {
        const line = lines.findIndex((text) => text.includes('"name"')) + 1;
        ctx.violated(Math.max(1, line), 1, `${name} has no entry in the allow-list`);
      }
      return ctx.checked();
    }
    const manifest = manifestPath(file.relativePath, files);
    if (manifest === undefined) return ctx.skipped();
    const own = nameOf(files.get(manifest));
    const allowed = ALLOWED[own ?? ""];
    // An unlisted package is reported once, in its package.json, not at every import.
    if (own === undefined || allowed === undefined) return ctx.checked();
    const workspace = new Set(
      [...files.keys()].filter((p) => /^packages\/[^/]+\/package\.json$/.test(p)).map((p) => nameOf(files.get(p))),
    );
    const sites = importSites(ctx.ast().program);
    for (const specifier of new Set(file.imports)) {
      const target = packageOf(specifier);
      if (target === own || !workspace.has(target) || allowed.includes(target)) continue;
      const { line, column } = sites.get(specifier)?.loc.start ?? { line: 1, column: 0 };
      ctx.violated(line, column + 1, `${own} may not import ${target}: ${(lines[line - 1] ?? "").trim()}`);
    }
    return ctx.checked();
  },
} satisfies Rule;
