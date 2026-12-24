import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type * as TSESTree from "./tsestree.js";

/**
 * A syntax tree for rules, the same whichever parser made it.
 *
 * Rules see TSESTree: the ESTree dialect typescript-eslint defines for TypeScript, with `range`,
 * `loc` and `parent` on every node and the file's comments on the program. Two parsers produce it:
 *
 * - `typescript`: the project's own TypeScript, through typescript-estree. Chosen when the project
 *   can resolve `typescript`, so rules parse with the version the project compiles with.
 * - `oxc`: a native parser shipped with this package, for projects without TypeScript.
 *
 * oxc's output differs from typescript-estree's only mechanically: it writes `null` for some absent
 * children where typescript-estree leaves them undefined, adds `start`/`end` and a `hashbang`, and
 * has no `loc`. {@link normalizeOxc} removes those differences, and a spec holds both parsers
 * to the same tree over a syntax corpus and this package's own source. Known to differ still, and in neither:
 * `sourceType`, entities in JSX text (oxc leaves `&lt;` as written), the start of a decorated parameter with a
 * default, and lines after a U+2028. `raw` is the escape hatch to the parser's own objects.
 */

export type { TSESTree };
export type Parser = "typescript" | "oxc";

export type Raw =
  | {
      parser: "typescript";
      /** The TypeScript compiler node a tree node came from: `as ts.Node`, from the `typescript` you have. */
      tsNode(node: TSESTree.Node): unknown;
    }
  | {
      parser: "oxc";
      /** oxc's `parseSync` result: its module record (static imports and exports) and the rest. */
      result: unknown;
    };

export interface Ast {
  program: TSESTree.Program;
  parser: Parser;
  raw: Raw;
}

export class ParseError extends Error {
  constructor(
    readonly file: string,
    readonly line: number,
    readonly column: number,
    message: string,
  ) {
    super(`${file}:${line}:${column}: ${message}`);
  }
}

/** Keys oxc sets to `null` where typescript-estree leaves them undefined, measured over the corpus. */
const NULL_MEANS_ABSENT = new Set([
  "typeAnnotation",
  "typeArguments",
  "typeParameters",
  "returnType",
  "directive",
  "accessibility",
  "superTypeArguments",
  "constraint",
  "default",
  "initializer",
]);
/** Keys that mean "absent" only on these node types. */
const NULL_MEANS_ABSENT_ON: Record<string, string> = {
  value: "RestElement",
  body: "TSDeclareFunction",
  readonly: "TSMappedType",
};
/** Where typescript-estree itself writes `null` for one of the keys above. */
const NULL_KEPT_ON: Record<string, string> = {
  typeArguments: "TSImportType",
  typeAnnotation: "TSTypePredicate",
};

const SKIP = new Set(["parent", "loc", "range"]);
const isNode = (value: unknown): value is TSESTree.Node =>
  typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";

/** The objects directly under `node` (nodes, comments, and the like), in key order. */
function children(node: object): object[] {
  return Object.entries(node).flatMap(([key, value]) => {
    if (SKIP.has(key) || typeof value !== "object" || value === null) return [];
    return Array.isArray(value) ? value.filter((v): v is object => typeof v === "object" && v !== null) : [value];
  });
}

/** Call `visit` on every node under `root`, depth first, with its parent. */
export function walk(
  root: TSESTree.Node,
  visit: (node: TSESTree.Node, parent: TSESTree.Node | undefined) => void,
): void {
  const step = (node: TSESTree.Node, parent: TSESTree.Node | undefined) => {
    visit(node, parent);
    for (const child of children(node)) if (isNode(child)) step(child, node);
  };
  step(root, undefined);
}

/** Set every node's `parent`. */
function linkParents(program: TSESTree.Program): void {
  walk(program, (node, parent) => {
    if (parent !== undefined) (node as { parent: TSESTree.Node }).parent = parent;
  });
}

/** Line starts of `code`, for turning offsets into `loc`. */
function lineStarts(code: string): number[] {
  const starts = [0];
  for (let i = code.indexOf("\n"); i !== -1; i = code.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

function locator(code: string): (offset: number) => TSESTree.Position {
  const starts = lineStarts(code);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] as number) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: offset - (starts[lo] as number) };
  };
}

/** An object without a type is a value, not a node, and keeps its nulls: a template's `cooked`, for one. */
const nullMeansAbsent = (type: string | undefined, key: string): boolean =>
  type !== undefined && (NULL_MEANS_ABSENT.has(key) ? NULL_KEPT_ON[key] !== type : NULL_MEANS_ABSENT_ON[key] === type);

type Loose = Record<string, unknown> & { type?: string; start?: number; end?: number };

/** Rewrite oxc's tree in place into typescript-estree's shape. */
export function normalizeOxc(program: Loose, comments: Loose[], code: string): TSESTree.Program {
  const at = locator(code);
  const fix = (node: Loose) => {
    // typescript-estree has no `computed` on an enum member unless it is computed.
    if (node.type === "TSEnumMember" && node["computed"] === false) delete node["computed"];
    const { start, end } = node;
    delete node.start;
    delete node.end;
    if (start !== undefined && end !== undefined) {
      node["range"] = [start, end];
      node["loc"] = { start: at(start), end: at(end) };
    }
    for (const [key, value] of Object.entries(node))
      if (value === null && nullMeansAbsent(node.type, key)) node[key] = undefined;
    for (const child of children(node)) fix(child as Loose);
  };
  delete program["hashbang"];
  fix(program);
  program["comments"] = comments.map((c) => {
    fix(c);
    return c;
  });
  return program as unknown as TSESTree.Program;
}

const JSX = /\.[jt]sx$/;

/**
 * What is used of typescript-estree. Its own declarations import from `typescript`, and a consumer type-checks
 * this file, so it is loaded by a name the checker does not follow.
 */
interface TypescriptEstree {
  parseAndGenerateServices(
    code: string,
    options: Record<string, unknown>,
  ): { ast: TSESTree.Program; services: { esTreeNodeToTSNodeMap: { get(node: TSESTree.Node): unknown } } };
}
const TYPESCRIPT_ESTREE: string = "@typescript-eslint/typescript-estree";
let estree: TypescriptEstree | undefined;
type Oxc = typeof import("oxc-parser");
let oxc: Oxc | undefined;

/**
 * Whether the project declares `typescript` in its package.json. Resolvability would not do: Bun
 * installs typescript-estree's peer `typescript` into every project that installs this package.
 */
export function projectHasTypescript(root: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<
      string,
      Record<string, unknown> | undefined
    >;
    return ["dependencies", "devDependencies", "peerDependencies"].some(
      (field) => pkg[field]?.["typescript"] !== undefined,
    );
  } catch {
    return false;
  }
}

/** With TypeScript 7 installed, what loading throws is a property missing from `undefined`. */
export function noTypescriptParser(cause: unknown): never {
  throw new Error(
    `[rules] parser = "typescript" did not load (${String(cause)}). TypeScript 7 cannot be used for it, having no JS API: ` +
      "delete the setting to parse with oxc, or install TypeScript 5.9",
    { cause },
  );
}

/** Load `parser`'s module. Parsing is synchronous after this, so a rule's check can stay synchronous. */
export async function loadParser(parser: Parser): Promise<void> {
  if (parser === "typescript")
    estree ??= (await import(TYPESCRIPT_ESTREE).catch(noTypescriptParser)) as TypescriptEstree;
  else oxc ??= await import("oxc-parser");
}

/**
 * The major version of the `typescript` installed for `root`, if any: in its node_modules, or in one
 * above it, where a workspace may keep it. TypeScript 7 is the native compiler, with no JS API for
 * typescript-estree to drive.
 */
export function installedTypescriptMajor(root: string): number | undefined {
  try {
    const { version } = JSON.parse(readFileSync(join(root, "node_modules", "typescript", "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof version === "string" ? Number.parseInt(version, 10) : undefined;
  } catch {
    const above = dirname(root); // not here, so look where Node would look next
    return above === root ? undefined : installedTypescriptMajor(above);
  }
}

/** `parser` if the project names one, else typescript when the project has a JS-API one (before 7), else oxc. */
export function chooseParser(setting: Parser | "auto", root: string): Parser {
  if (setting !== "auto") return setting;
  const major = installedTypescriptMajor(root);
  return projectHasTypescript(root) && (major === undefined || major < 7) ? "typescript" : "oxc";
}

/** Parse `code` (from `file`, which picks TS or TSX) with `parser`, loading it first. */
export async function parse(file: string, code: string, parser: Parser): Promise<Ast> {
  await loadParser(parser);
  return parseLoaded(file, code, parser);
}

/** Parse with a parser {@link loadParser} has loaded. Throws {@link ParseError}. */
export function parseLoaded(file: string, code: string, parser: Parser): Ast {
  return parser === "typescript"
    ? viaTypescript(file, code, estree as TypescriptEstree)
    : viaOxc(file, code, oxc as Oxc);
}

function viaTypescript(file: string, code: string, module: TypescriptEstree): Ast {
  let parsed: ReturnType<TypescriptEstree["parseAndGenerateServices"]>;
  try {
    parsed = module.parseAndGenerateServices(code, {
      filePath: file,
      jsx: JSX.test(file),
      range: true,
      loc: true,
      comment: true,
      preserveNodeMaps: true,
      loggerFn: false,
    });
  } catch (error) {
    const { location, message } = error as { location?: { start: { line: number; column: number } }; message: string };
    // default-ok: an error that names no place is reported at the start of the file
    throw new ParseError(file, location?.start.line ?? 1, (location?.start.column ?? 0) + 1, message);
  }
  linkParents(parsed.ast);
  const map = parsed.services.esTreeNodeToTSNodeMap;
  return {
    program: parsed.ast,
    parser: "typescript",
    raw: { parser: "typescript", tsNode: (node) => map.get(node) },
  };
}

function viaOxc(file: string, code: string, module: Oxc): Ast {
  const lang = /\.tsx$/.test(file) ? "tsx" : /\.[cm]?ts$/.test(file) ? "ts" : "jsx";
  const result = module.parseSync(file, code, { lang, astType: "ts", preserveParens: false, range: true });
  const error = result.errors[0];
  if (error !== undefined) {
    const { line, column } = locator(code)(error.labels[0]?.start ?? 0);
    throw new ParseError(file, line, column + 1, error.message);
  }
  const program = normalizeOxc(result.program as unknown as Loose, result.comments as unknown as Loose[], code);
  linkParents(program);
  return { program, parser: "oxc", raw: { parser: "oxc", result } };
}
