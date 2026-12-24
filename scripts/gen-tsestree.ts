/**
 * `bun run gen-tsestree`: writes src/engine/tsestree.d.ts, the TSESTree types in one file that imports nothing.
 *
 * Rules see these types, so a consumer's type check reads them. Upstream's own files import from
 * `typescript`, which makes them depend on the version a project has. This takes the declarations as they
 * are, from `@typescript-eslint/types` (a dev dependency), and changes two things: the operator maps, which
 * are only read for their values, get plain names for keys, and the interfaces that add `parent`, upstream
 * a module augmentation, stand in the same file, where they merge.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import ts from "typescript";

const ROOT = join(import.meta.dir, "..");
export const OUTPUT = join(ROOT, "src", "engine", "tsestree.d.ts");
const UPSTREAM = join(ROOT, "node_modules", "@typescript-eslint", "types");

/** What the declarations may name without declaring it: from TypeScript's own library. */
const GLOBALS = new Set(["Exclude", "Pick", "RegExp"]);

export interface Upstream {
  version: string;
  licence: string;
  /** `dist/generated/ast-spec.d.ts`: every type. */
  spec: string;
  /** `dist/ts-estree.d.ts`: `parent`, as an augmentation of the first. */
  parents: string;
}

export function readUpstream(): Upstream {
  const read = (path: string) => readFileSync(join(UPSTREAM, path), "utf8");
  const { version } = JSON.parse(read("package.json")) as { version: string };
  return {
    version,
    licence: read("LICENSE"),
    spec: read("dist/generated/ast-spec.d.ts"),
    parents: read("dist/ts-estree.d.ts"),
  };
}

const parse = (name: string, text: string) => ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);

/** A statement this does not know is an upstream change to look at, not one to leave out. */
function unknown(statement: ts.Node): never {
  const line = statement.getText().split("\n")[0];
  throw new Error(`gen-tsestree does not know this statement in ${statement.getSourceFile().fileName}: ${line}`);
}

const importOf = (statement: ts.Statement, clause: string) =>
  ts.isImportDeclaration(statement) && statement.importClause?.getText() === clause;
const isEmptyExport = (statement: ts.Statement) => statement.getText() === "export {};";

type Declaration = ts.InterfaceDeclaration | ts.TypeAliasDeclaration | ts.EnumDeclaration;
const isDeclaration = (node: ts.Node): node is Declaration =>
  ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node);

/** With its doc comment. */
const textOf = (node: ts.Node) => node.getFullText().replace(/^(?:[ \t]*\n)+/, "");

function specDeclarations(source: ts.SourceFile): Declaration[] {
  return source.statements.flatMap((statement) => {
    if (importOf(statement, "type { SyntaxKind }") || isEmptyExport(statement)) return [];
    return isDeclaration(statement) ? [statement] : unknown(statement);
  });
}

/** What upstream's second file exports beside the namespace, or as it. */
const NOT_TSESTREE = /^export (?:\* as TSESTree from |type NodeWithParent = )/;

function parentInterfaces(source: ts.SourceFile): ts.InterfaceDeclaration[] {
  return source.statements.flatMap((statement) => {
    if (importOf(statement, "type * as TSESTree") || NOT_TSESTREE.test(statement.getText())) return [];
    if (!ts.isModuleDeclaration(statement) || !statement.body || !ts.isModuleBlock(statement.body))
      return unknown(statement);
    return statement.body.statements.map((s) => (ts.isInterfaceDeclaration(s) ? s : unknown(s)));
  });
}

/** Names used as a type and declared nowhere: the compiler reads one as `any`, in silence, in a declaration file. */
function undeclared(source: ts.SourceFile): string[] {
  const declared = new Set([...GLOBALS, ...source.statements.filter(isDeclaration).map((d) => d.name.text)]);
  const missing = new Set<string>();
  const visit = (node: ts.Node, scope: ReadonlySet<string>) => {
    const own = (node as { typeParameters?: ts.NodeArray<ts.TypeParameterDeclaration> }).typeParameters ?? [];
    const inner = new Set([...scope, ...own.map((p) => p.name.text)]);
    if (ts.isTypeReferenceNode(node) || ts.isExpressionWithTypeArguments(node)) {
      const [name = ""] = (ts.isTypeReferenceNode(node) ? node.typeName : node.expression).getText().split(".");
      if (!inner.has(name)) missing.add(name);
    }
    ts.forEachChild(node, (child) => visit(child, inner));
  };
  visit(source, declared);
  return [...missing];
}

export function generate({ version, licence, spec, parents }: Upstream): string {
  const types = specDeclarations(parse("ast-spec.d.ts", spec));
  const exported = new Set(types.filter((t) => t.getText().startsWith("export ")).map((t) => t.name.text));
  const names = new Set(types.map((t) => t.name.text));
  const merged = parentInterfaces(parse("ts-estree.d.ts", parents)).map((i) => {
    if (!names.has(i.name.text))
      throw new Error(`gen-tsestree: \`parent\` is for ${i.name.text}, which is not declared`);
    const text = textOf(i).replace(/^ {4}/gm, "").replaceAll("TSESTree.", "");
    return `${exported.has(i.name.text) ? "export " : ""}declare ${text}`;
  });
  const header = [
    `The TSESTree types of @typescript-eslint/types ${version}, in one file. Generated, do not edit: bun run gen-tsestree`,
    "",
    ...licence.trim().split("\n"),
  ];
  const file = [
    `/*\n${header.map((line) => ` * ${line}`.trimEnd()).join("\n")}\n */`,
    ...types.map((t) => textOf(t).replace(/\[SyntaxKind\.(\w+)\]/g, "$1")),
    ...merged,
    "export {};\n",
  ].join("\n");
  const missing = undeclared(parse("tsestree.d.ts", file));
  if (missing.length > 0) throw new Error(`gen-tsestree: used but not declared: ${missing.join(", ")}`);
  return file;
}

if (import.meta.main) await Bun.write(OUTPUT, generate(readUpstream()));
