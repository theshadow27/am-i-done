import { posix } from "node:path";

import { type FileMeta, type Rule, type TSESTree, walk } from "am-i-done";

/**
 * A relative import that climbs out of a package (`../../api/src/client.ts`) reaches around the
 * package boundary: it skips the other package's declared entry point, its `package.json`
 * dependency, and any build step, and it works on one machine's directory layout only. Import the
 * package by its name instead, and let the workspace resolve it.
 *
 * Not caught: a package name that is resolved to another package's source through a path alias,
 * and specifiers built at run time. Packages are found by the nearest package.json under
 * `packages/`, so edit `files` if yours live elsewhere.
 */
const SOURCE = "{ts,tsx,mts,cts,js,jsx,mjs,cjs}";

/** The package.json that owns `path`: the nearest one in the loaded files, walking up. */
const manifestPath = (path: string, files: ReadonlyMap<string, FileMeta>): string | undefined => {
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    const candidate = posix.join(dir, "package.json");
    if (files.has(candidate)) return candidate;
    if (dir === ".") return undefined;
  }
};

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
  id: "no-cross-package-relative-imports",
  type: "check",
  category: "architecture",
  ast: true,
  files: ["packages/**/package.json", `packages/**/*.${SOURCE}`],
  scold: "A relative import leaves its own package; import the other package by name.",
  guidance: [
    "Import the package by its name (`@example/api`), not by a path into its directory.",
    "If the code you need is not exported, add it to that package's entry point.",
    "If both packages need it and neither should own it, move it into a third package.",
  ],
  anchors: [(files) => [...files.keys()].some((path) => /^packages\/[^/]+\/package\.json$/.test(path))],
  check(ctx) {
    const { file, files } = ctx;
    if (file.ext === "json") return ctx.skipped();
    const own = manifestPath(file.relativePath, files);
    if (own === undefined) return ctx.skipped();
    const lines = file.content.split("\n");
    const sites = importSites(ctx.ast().program);
    for (const specifier of new Set(file.imports)) {
      if (!specifier.startsWith(".")) continue;
      // Joining "index" treats the target as a directory, so `..` out to the package root works too.
      const target = posix.join(posix.dirname(file.relativePath), specifier, "index");
      if (manifestPath(target, files) === own) continue;
      const { line, column } = sites.get(specifier)?.loc.start ?? { line: 1, column: 0 };
      ctx.violated(line, column + 1, `${specifier} leaves its package: ${(lines[line - 1] ?? "").trim()}`);
    }
    return ctx.checked();
  },
} satisfies Rule;
