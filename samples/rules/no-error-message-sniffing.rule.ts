import { type Rule, type TSESTree, walk } from "am-i-done";

/**
 * An error's message is prose. It is reworded between releases, translated by the platform, and
 * different in every runtime, so `if (err.message.includes("not found"))` works until the day a
 * dependency changes a word, and then the branch silently stops running. Branch on something a
 * producer promises: an error class (`instanceof`), a `code`, or a `cause`.
 *
 * Only the condition is flagged: the message is tested inside an `if`, a ternary, a loop test or
 * an `&&`/`||`. Printing, logging or rethrowing a message is fine, and so is testing a string that
 * is not an error's message. Deliberately not caught: a message copied into a variable first
 * (`const m = err.message; if (m.includes(...))`), and an exact comparison (`err.message === "x"`).
 * Both are the same mistake, but following them needs data flow that a syntax rule does not have.
 */
const TESTS_A_STRING = new Set(["includes", "startsWith", "endsWith", "indexOf", "match", "search"]);
/** Names that, as the owner of `.message`, mean an error is being read. */
const ERROR_NAME = /^(?:e|err|error|ex|exc|exception|cause|reason|caught)$/i;
const ERROR_PROPERTY = new Set(["cause", "error", "reason"]);
const COMPARISONS = new Set(["==", "===", "!=", "!==", "<", "<=", ">", ">="]);

type Expr = TSESTree.Node;

/** Strips the wrappers that change nothing at runtime: `(x as Error)`, `x!`, optional chains. */
function unwrap(node: Expr): Expr {
  return node.type === "TSAsExpression" || node.type === "TSNonNullExpression" || node.type === "ChainExpression"
    ? unwrap(node.expression)
    : node;
}

const propertyName = (member: TSESTree.MemberExpression): string | undefined =>
  !member.computed && member.property.type === "Identifier" ? member.property.name : undefined;

function isErrorLike(node: Expr): boolean {
  const inner = unwrap(node);
  if (inner.type === "Identifier") return ERROR_NAME.test(inner.name);
  return inner.type === "MemberExpression" && ERROR_PROPERTY.has(propertyName(inner) ?? "");
}

function isErrorMessage(node: Expr): boolean {
  const inner = unwrap(node);
  return inner.type === "MemberExpression" && propertyName(inner) === "message" && isErrorLike(inner.object);
}

/** `err.message.includes(x)`, `err.message.match(re)` or `re.test(err.message)`. */
function testsMessage(call: TSESTree.CallExpression): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== "MemberExpression") return false;
  const method = propertyName(callee) ?? "";
  if (method === "test") return call.arguments[0] !== undefined && isErrorMessage(call.arguments[0]);
  return TESTS_A_STRING.has(method) && isErrorMessage(callee.object);
}

/** Whether `node`'s value decides a branch, looking up through `!`, comparisons and chains. */
function decidesBranch(node: Expr): boolean {
  const parent = node.parent;
  if (parent === undefined) return false;
  switch (parent.type) {
    case "IfStatement":
    case "ConditionalExpression":
    case "WhileStatement":
    case "DoWhileStatement":
      return parent.test === node;
    case "LogicalExpression":
      return parent.operator !== "??";
    case "UnaryExpression":
      return parent.operator === "!" && decidesBranch(parent);
    case "BinaryExpression":
      return COMPARISONS.has(parent.operator) && decidesBranch(parent);
    case "ChainExpression":
    case "TSNonNullExpression":
      return decidesBranch(parent);
    default:
      return false;
  }
}

export default {
  id: "no-error-message-sniffing",
  type: "check",
  category: "conventions",
  ast: true,
  tests: "exclude",
  scold: "A branch that depends on the wording of an error message, which changes without notice.",
  guidance: [
    "Test `err instanceof SomeError`, or a `code` the producer documents (`err.code === 'ENOENT'`).",
    "If you own the thrower, give it a class or a `code` and throw that.",
    "If you do not, wrap the call once at the boundary, translate the message there into a class or a `code`, and keep the sniffing out of the callers.",
  ],
  check(ctx) {
    const lines = ctx.file.content.split("\n");
    walk(ctx.ast().program, (node) => {
      if (node.type !== "CallExpression" || !testsMessage(node) || !decidesBranch(node)) return;
      const { line, column } = node.loc.start;
      ctx.violated(line, column + 1, (lines[line - 1] ?? "").trim());
    });
    return ctx.checked();
  },
} satisfies Rule;
