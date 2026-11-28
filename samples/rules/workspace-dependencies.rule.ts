import { isBuiltin } from "node:module";
import { posix } from "node:path";
import { type FileMeta, type Rule, type TSESTree, walk } from "am-i-done";

/**
 * A workspace package that imports something its package.json does not declare works by accident:
 * the import resolves because the root hoisted it, and breaks the day the package is installed,
 * published or built alone. The reverse rots too: a declared dependency nothing imports is install
 * weight and a false statement about what the package needs. This rule keeps package.json and the
 * code in step. Production code must import only `dependencies` (or `peerDependencies`); specs and
 * build scripts may also use `devDependencies`. A missing declaration is flagged at the import, an
 * unused one in package.json.
 *
 * Not caught: type-only imports (the compiler erases them, so no specifier is seen), specifiers
 * built at run time, and packages used only through the command line (a `devDependencies` entry
 * such as a bundler; list those in TOOLING). `@types/*` entries are never reported as unused.
 * Packages are found by the nearest package.json under `packages/`, so edit `files` if yours live
 * elsewhere.
 */
const SOURCE = "{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
/** Top-level directories of a package whose code is build or test support, not production. */
const SUPPORT_DIRS = new Set(["scripts", "test", "tests"]);
/** Dev dependencies that are run, not imported. */
const TOOLING = new Set(["typescript", "@biomejs/biome"]);

type Deps = Readonly<Record<string, string>>;
interface Manifest {
  name?: string;
  dependencies: Deps;
  devDependencies: Deps;
  peerDependencies: Deps;
}

/** The package.json that owns `path`: the nearest one in the loaded files, walking up. */
const manifestPath = (path: string, files: ReadonlyMap<string, FileMeta>): string | undefined => {
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    const candidate = posix.join(dir, "package.json");
    if (files.has(candidate)) return candidate;
    if (dir === ".") return undefined;
  }
};

const readManifest = (manifest: FileMeta | undefined): Manifest => {
  const empty = { dependencies: {}, devDependencies: {}, peerDependencies: {} };
  try {
    const parsed = JSON.parse(manifest?.content ?? "") as Partial<Manifest>;
    return { ...empty, ...parsed };
  } catch {
    return empty;
  }
};

/** `@scope/name/deep/path` and `name/deep/path` are both imports of the package at the front. */
const packageOf = (specifier: string): string =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

/** The packages a file imports: not relative paths, and not the runtime's own `node:` and `bun:` modules. */
const externalPackages = (file: FileMeta): Set<string> =>
  new Set(
    file.imports
      .filter((s) => !s.startsWith(".") && !s.startsWith("bun:") && s !== "bun" && !isBuiltin(s))
      .map(packageOf),
  );

/** Whether `file` is a spec, or lives under a support directory of the package at `root`. */
const isSupport = (file: FileMeta, root: string): boolean =>
  file.isTest || SUPPORT_DIRS.has(posix.relative(root, file.relativePath).split("/")[0] ?? "");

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

/** Where each package is first imported from, for reporting at the import. */
const importSites = (program: TSESTree.Program): Map<string, TSESTree.Node> => {
  const sites = new Map<string, TSESTree.Node>();
  walk(program, (node) => {
    const source = sourceOf(node);
    if (source?.type === "Literal" && typeof source.value === "string" && !sites.has(packageOf(source.value)))
      sites.set(packageOf(source.value), node);
  });
  return sites;
};

export default {
  id: "workspace-dependencies",
  type: "check",
  category: "architecture",
  ast: true,
  files: ["packages/*/package.json", `packages/**/*.${SOURCE}`],
  scold: "A package's imports and its package.json dependencies disagree.",
  guidance: [
    "Add a missing import to `dependencies`, or to `devDependencies` when only specs and build scripts use it.",
    'A workspace package is declared like any other: `"@example/db": "workspace:*"`.',
    "Delete a declared dependency nothing imports, or move the code that needs it into the package.",
  ],
  anchors: [(files) => [...files.keys()].some((path) => /^packages\/[^/]+\/package\.json$/.test(path))],
  check(ctx) {
    const { file, files } = ctx;
    const lines = file.content.split("\n");
    if (file.ext === "json") {
      const { name, dependencies, devDependencies } = readManifest(file);
      const used = new Set(
        [...files.values()]
          .filter((other) => other.ext !== "json" && manifestPath(other.relativePath, files) === file.relativePath)
          .flatMap((other) => [...externalPackages(other)]),
      );
      const unused = [...Object.keys(dependencies), ...Object.keys(devDependencies)].filter(
        (dep) => dep !== name && !used.has(dep) && !dep.startsWith("@types/") && !TOOLING.has(dep),
      );
      for (const dep of unused) {
        const line = lines.findIndex((text) => text.includes(`"${dep}"`)) + 1;
        ctx.violated(Math.max(1, line), 1, `${dep} is declared but nothing in the package imports it`);
      }
      return ctx.checked();
    }
    const manifest = manifestPath(file.relativePath, files);
    if (manifest === undefined) return ctx.skipped();
    const { name, dependencies, devDependencies, peerDependencies } = readManifest(files.get(manifest));
    const support = isSupport(file, posix.dirname(manifest));
    const sites = importSites(ctx.ast().program);
    for (const dep of externalPackages(file)) {
      const declared = dep in dependencies || dep in peerDependencies || (support && dep in devDependencies);
      if (declared || dep === name) continue;
      const { line, column } = sites.get(dep)?.loc.start ?? { line: 1, column: 0 };
      const where = support ? "dependencies or devDependencies" : "dependencies";
      ctx.violated(line, column + 1, `${dep} is not in ${where}: ${(lines[line - 1] ?? "").trim()}`);
    }
    return ctx.checked();
  },
} satisfies Rule;
