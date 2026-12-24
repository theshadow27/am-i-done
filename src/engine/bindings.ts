import type { TSESTree } from "@typescript-eslint/types";

import { walk } from "./ast.js";

/**
 * What the names in a file are bound to, by scope: enough for a rule to tell the global `Bun` from a
 * parameter called `Bun`, and to follow an import or a `const` alias back to where it came from.
 *
 * An assignment after the declaration (`let b; b = Bun`) is not followed.
 */
export type Binding =
  /** `name`: the export imported, or `*` for the whole module. */
  | { kind: "import"; source: string; name: string }
  /** Initialised from `init`; `keys`: the properties a destructuring goes through to take it, outermost first. */
  | { kind: "value"; init: TSESTree.Expression; keys: readonly string[] }
  /** A parameter, function, class, enum, namespace or anything else that says nothing about its value. */
  | { kind: "other" };

/** One for each declaration, so that two names are the same variable when their bindings are the same object. */
const other = (): Binding => ({ kind: "other" });
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const SCOPES = new Set([
  ...FUNCTIONS,
  "Program",
  "BlockStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "SwitchStatement",
  "CatchClause",
  "StaticBlock",
  "TSModuleBlock",
]);
const VAR_SCOPES = new Set([...FUNCTIONS, "Program", "StaticBlock", "TSModuleBlock"]);

/** The nearest node of `kinds` at or above `node`; the program is in every set. */
function enclosing(node: TSESTree.Node, kinds: ReadonlySet<string>): TSESTree.Node {
  let at = node;
  while (!kinds.has(at.type)) at = at.parent as TSESTree.Node;
  return at;
}

/** A property's or member's name, when it is written out: `a.b`, `a["b"]`, `{ b }`. */
export function staticKey(key: TSESTree.Node, computed: boolean): string | undefined {
  if (key.type === "Identifier" && !computed) return key.name;
  return staticString(key);
}

/** A string with no moving parts. */
export function staticString(node: TSESTree.Node | null | undefined): string | undefined {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value.raw;
  return undefined;
}

/** The name a specifier takes from its module: `a` of `import { a as b }` and `export { a as b }`, `*` for a namespace. */
export const sourceName = (specifier: TSESTree.ImportClause | TSESTree.ExportSpecifier): string => {
  if (specifier.type === "ImportNamespaceSpecifier") return "*";
  if (specifier.type === "ImportDefaultSpecifier") return "default";
  const name = specifier.type === "ImportSpecifier" ? specifier.imported : specifier.local;
  return name.type === "Identifier" ? name.name : name.value;
};

export interface Bindings {
  /** What `name` means at `at`; `undefined` when nothing in the file declares it (a global). */
  lookup(name: string, at: TSESTree.Node): Binding | undefined;
}

export function bindings(program: TSESTree.Program): Bindings {
  const scopes = new Map<TSESTree.Node, Map<string, Binding>>();
  const declare = (scope: TSESTree.Node, name: string, binding: Binding) => {
    const names = scopes.get(scope) ?? new Map<string, Binding>();
    scopes.set(scope, names.set(name, binding));
  };
  /** Every name a pattern declares, as `other`: parameters, nested destructuring, a rest. */
  const declarePattern = (scope: TSESTree.Node, pattern: TSESTree.Node) => {
    if (pattern.type === "Identifier") declare(scope, pattern.name, other());
    else if (pattern.type === "AssignmentPattern") declarePattern(scope, pattern.left);
    else if (pattern.type === "RestElement") declarePattern(scope, pattern.argument);
    else if (pattern.type === "TSParameterProperty") declarePattern(scope, pattern.parameter);
    else if (pattern.type === "ArrayPattern")
      for (const element of pattern.elements) element !== null && declarePattern(scope, element);
    else if (pattern.type === "ObjectPattern")
      for (const p of pattern.properties) declarePattern(scope, p.type === "Property" ? p.value : p);
  };
  const declareVariable = (node: TSESTree.VariableDeclarator, parent: TSESTree.VariableDeclaration) => {
    const scope = enclosing(parent, parent.kind === "var" ? VAR_SCOPES : SCOPES);
    const { id, init } = node;
    declarePattern(scope, id);
    if (init === null) return;
    const take = (pattern: TSESTree.Node, keys: readonly string[]) => {
      if (pattern.type === "Identifier") declare(scope, pattern.name, { kind: "value", init, keys });
      else if (pattern.type === "AssignmentPattern") take(pattern.left, keys);
      else if (pattern.type === "ObjectPattern")
        for (const p of pattern.properties) {
          // A rest is the object again, less what was taken beside it.
          if (p.type === "RestElement") take(p.argument, keys);
          else {
            const key = staticKey(p.key, p.computed);
            if (key !== undefined) take(p.value, [...keys, key]);
          }
        }
    };
    take(id, []);
  };
  walk(program, (node, parent) => {
    if (node.type === "ImportDeclaration")
      for (const s of node.specifiers)
        declare(program, s.local.name, { kind: "import", source: node.source.value, name: sourceName(s) });
    else if (node.type === "TSImportEqualsDeclaration") {
      const { moduleReference: from } = node;
      const source = from.type === "TSExternalModuleReference" ? staticString(from.expression) : undefined;
      declare(program, node.id.name, source === undefined ? other() : { kind: "import", source, name: "*" });
    } else if (node.type === "VariableDeclarator") declareVariable(node, parent as TSESTree.VariableDeclaration);
    else if (node.type === "CatchClause" && node.param !== null) declarePattern(node, node.param);
    else if (node.type === "ClassDeclaration" || node.type === "FunctionDeclaration") {
      if (node.id !== null) declare(enclosing(parent as TSESTree.Node, SCOPES), node.id.name, other());
    }
    // A `declare` says that the name exists elsewhere, and `declare global` is no name at all.
    else if ((node.type === "TSEnumDeclaration" || node.type === "TSModuleDeclaration") && !node.declare) {
      let name: TSESTree.Node = node.id;
      while (name.type === "TSQualifiedName") name = name.left; // `namespace A.B` declares `A`.
      declarePattern(enclosing(parent as TSESTree.Node, SCOPES), name);
    }
    // The name of an expression is known inside it only.
    else if ((node.type === "ClassExpression" || node.type === "FunctionExpression") && node.id !== null)
      declare(node, node.id.name, other());
    if ("params" in node && FUNCTIONS.has(node.type))
      for (const param of node.params as TSESTree.Node[]) declarePattern(node, param);
  });
  return {
    lookup(name, at) {
      for (let node: TSESTree.Node | undefined = at; node !== undefined; node = node.parent) {
        const found = scopes.get(node)?.get(name);
        if (found !== undefined) return found;
      }
      return undefined;
    },
  };
}
