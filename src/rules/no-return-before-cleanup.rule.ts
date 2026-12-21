import { type TSESTree, walk } from "../engine/ast.js";
import { type Rule, snippetAt } from "../engine/rule.js";

/**
 * `return promise` leaves an async function as soon as the Promise is handed back. A `using`
 * binding is disposed, and a `finally` block runs, at that moment, while the Promise is still
 * pending. The work the Promise stands for then runs against a resource that is already gone.
 * `return await promise` keeps the function (and the cleanup) waiting until it settles.
 *
 * Type-only wrappers do not change the runtime value, so they are stripped before the check.
 * Nested functions have their own returns: a `using` or `try`/`finally` outside them is not in
 * play. A `return` in `finally` does not leave that `try`, though it can still leave an outer
 * `using` or an outer `try`/`finally`.
 */
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const TYPE_WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);
/** These values are never thenable, so returning them cannot race with disposal. */
const INERT = new Set([
  "Literal",
  "TemplateLiteral",
  "ArrayExpression",
  "FunctionExpression",
  "ArrowFunctionExpression",
  // Comparisons, arithmetic, `typeof`, `!`, `void`, `++`: the result is always a primitive.
  "BinaryExpression",
  "UnaryExpression",
  "UpdateExpression",
]);

const isFunction = (node: TSESTree.Node): boolean => FUNCTIONS.has(node.type);

/** Async generators yield; their `return` is not the Promise this rule is about. */
function isAsyncFunction(node: TSESTree.Node): boolean {
  if (node.type === "ArrowFunctionExpression") return node.async;
  return (node.type === "FunctionDeclaration" || node.type === "FunctionExpression") && node.async && !node.generator;
}

function unwrap(node: TSESTree.Expression): TSESTree.Expression {
  return TYPE_WRAPPERS.has(node.type) && "expression" in node ? unwrap(node.expression as TSESTree.Expression) : node;
}

function isAwaited(node: TSESTree.Expression): boolean {
  return unwrap(node).type === "AwaitExpression";
}

function isObviousNonPromise(node: TSESTree.Expression): boolean {
  const inner = unwrap(node);
  if (INERT.has(inner.type)) return true;
  if (inner.type === "Identifier" && inner.name === "undefined") return true;
  // A thenable object or class is assimilated as a Promise, after cleanup if it is not awaited.
  if (inner.type === "ObjectExpression") return !mayBeThenable(inner);
  return inner.type === "ClassExpression" && !classMayBeThenable(inner);
}

function mayBeThenable(node: TSESTree.ObjectExpression): boolean {
  return node.properties.some((prop) => {
    // A spread can copy a `then` property from a value the rule cannot see.
    if (prop.type === "SpreadElement") return true;
    if (prop.type !== "Property") return false;
    const name = staticKeyName(prop);
    if (name === "then") return true;
    // `__proto__:` sets the prototype, which may carry an inherited `then`. Shorthand is treated the same.
    if (name === "__proto__") return true;
    // A computed key that is not a known static string may be `"then"` at runtime.
    return prop.computed && name === undefined;
  });
}

function classMayBeThenable(node: TSESTree.ClassExpression): boolean {
  // A superclass can supply a static `then` the class body does not show.
  if (node.superClass !== null) return true;
  return node.body.body.some((member) => {
    if (
      member.type !== "MethodDefinition" &&
      member.type !== "PropertyDefinition" &&
      member.type !== "AccessorProperty"
    ) {
      return false;
    }
    if (!member.static) return false;
    const name = staticKeyName(member);
    if (name === "then") return true;
    return member.computed && name === undefined;
  });
}

/** Identifier (not computed), string literal, or a template with no interpolations. */
function staticKeyName(prop: { computed?: boolean; key: TSESTree.Node }): string | undefined {
  const key = prop.key;
  if (!prop.computed && key.type === "Identifier") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  if (key.type === "TemplateLiteral" && key.expressions.length === 0) return key.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

const isUsing = (node: TSESTree.Node): boolean =>
  node.type === "VariableDeclaration" && (node.kind === "using" || node.kind === "await using");

/** A `using` earlier in this statement list is disposed when the list is left, including by `return`. */
function usingBefore(body: readonly TSESTree.Statement[], child: TSESTree.Node): boolean {
  return body.some((stmt) => isUsing(stmt) && stmt.range[0] < child.range[0]);
}

/**
 * Walk out from `ret` to `fn`, without entering `fn` itself. Nested functions stop the walk at
 * their own function node, so their `using` and `try` belong to them alone.
 */
function exitsCleanup(ret: TSESTree.ReturnStatement, fn: TSESTree.Node): boolean {
  let child: TSESTree.Node = ret;
  let parent: TSESTree.Node | undefined = ret.parent;
  while (parent !== undefined && parent !== fn) {
    // Leaving `finally` does not leave this `try`; the `finally` is already running.
    if (parent.type === "TryStatement" && parent.finalizer !== null && child !== parent.finalizer) return true;
    if (parent.type === "BlockStatement" && usingBefore(parent.body, child)) return true;
    // typescript-estree accepts `using` in a bare `case`; oxc does not, so fixtures cannot show this.
    if (parent.type === "SwitchCase" && usingBefore(parent.consequent, child)) return true;
    if (parent.type === "ForOfStatement" && child === parent.body && isUsing(parent.left)) return true;
    if (parent.type === "ForStatement" && child === parent.body && parent.init != null && isUsing(parent.init)) {
      return true;
    }
    child = parent;
    parent = parent.parent;
  }
  return false;
}

export default {
  id: "no-return-before-cleanup",
  type: "check",
  category: "conventions",
  ast: true,
  scold: "This return may hand back a Promise, so `using` disposal or `finally` can run before that Promise settles.",
  guidance: [
    "Write `return await <expr>` so cleanup waits until the Promise settles.",
    "For a conditional or logical expression, wrap it: `return await (cond ? a : b)`.",
    "A primitive, `null`, `undefined`, or a bare `return` is already settled and does not need `await`.",
  ],
  check(ctx) {
    walk(ctx.ast().program, (node) => {
      if (node.type !== "ReturnStatement" || node.argument === null) return;
      let fn: TSESTree.Node | undefined;
      let up: TSESTree.Node | undefined = node.parent;
      while (up) {
        if (isFunction(up)) {
          fn = up;
          break;
        }
        up = up.parent;
      }
      if (fn === undefined || !isAsyncFunction(fn)) return;
      if (isAwaited(node.argument) || isObviousNonPromise(node.argument)) return;
      if (!exitsCleanup(node, fn)) return;
      ctx.violated(node.loc.start.line, node.loc.start.column + 1, snippetAt(ctx.file.content, node.range[0]));
    });
    return ctx.checked();
  },
} satisfies Rule;
