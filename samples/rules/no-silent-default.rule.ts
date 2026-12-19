import { type Rule, type TSESTree, walk } from "am-i-done";

/**
 * `?? 0`, `|| 0`, `?? false`, `?? []` and `?? ""` turn "this was never read" into a value that
 * looks measured. Once that result is added, compared or returned, a missing discount is "no
 * discount" and a missing count is zero, and no test or reviewer can tell the difference. Keep
 * unread distinct (`Measured<T> | Unread`, or a throw) so the caller has to handle the gap.
 *
 * Flagged, in non-test code: those five defaults (empty string in either quote style) when the
 * result flows into arithmetic (`+`, `-`, `*`, `/`, `%`, `**`, unary `+`/`-`/`~`, and the compound
 * assignments `+=`, `-=`, `*=`, `/=`, `%=`, `**=`), a comparison (`==`, `===`, `!=`, `!==`, `<`,
 * `<=`, `>`, `>=`), or a `return` (including an arrow's expression body). Wrappers that keep the
 * same value count: parentheses, `as`, `satisfies`, `!`, `await`, and a conversion call (`Number`,
 * `String`, `Boolean`, `BigInt`, `parseInt`, `parseFloat`).
 *
 * A default that is the contract carries a decision, not a suppression:
 * `// default-ok: absent means none by contract` on the expression's start line, the operator
 * line, or the fallback line, or on the standalone line immediately above one of those. A trailing
 * marker does not cover the next line. The reason after the colon is required; a bare
 * `// default-ok:` still flags. Deliberately not caught: a default stored in a variable and used
 * later, a default passed to a call that is not a conversion, `|| false` / `|| []` / `|| ""`,
 * `?? 1` and other non-listed fallbacks, and test files, where a stand-in zero is usually fixture
 * data rather than a reported number.
 */
const ARITHMETIC: ReadonlySet<string> = new Set(["+", "-", "*", "/", "%", "**"]);
const COMPOUND_ARITHMETIC: ReadonlySet<string> = new Set(["+=", "-=", "*=", "/=", "%=", "**="]);
const COMPARISON: ReadonlySet<string> = new Set(["==", "===", "!=", "!==", "<", "<=", ">", ">="]);
const UNARY_ARITHMETIC: ReadonlySet<string> = new Set(["+", "-", "~"]);
const CONVERTERS: ReadonlySet<string> = new Set(["Number", "String", "Boolean", "BigInt", "parseInt", "parseFloat"]);
const WRAPPERS: ReadonlySet<string> = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ChainExpression",
  "AwaitExpression",
  "LogicalExpression",
]);
const MARKER = /^\s*default-ok:(.*)$/s;

type Expr = TSESTree.Node;

/** Strips the wrappers that change nothing at runtime. */
function unwrap(node: Expr): Expr {
  return WRAPPERS.has(node.type) && "expression" in node ? unwrap(node.expression as Expr) : node;
}

function isZero(node: Expr): boolean {
  const inner = unwrap(node);
  return inner.type === "Literal" && inner.value === 0;
}

function isFalse(node: Expr): boolean {
  const inner = unwrap(node);
  return inner.type === "Literal" && inner.value === false;
}

function isEmptyString(node: Expr): boolean {
  const inner = unwrap(node);
  return inner.type === "Literal" && inner.value === "";
}

function isEmptyArray(node: Expr): boolean {
  const inner = unwrap(node);
  return inner.type === "ArrayExpression" && inner.elements.length === 0;
}

/** `?? 0`, `|| 0`, `?? false`, `?? []`, `?? ""`. */
function silentDefault(node: TSESTree.LogicalExpression): boolean {
  if (node.operator === "||") return isZero(node.right);
  if (node.operator !== "??") return false;
  return isZero(node.right) || isFalse(node.right) || isEmptyArray(node.right) || isEmptyString(node.right);
}

function converterCall(node: TSESTree.CallExpression): boolean {
  const callee = unwrap(node.callee);
  return callee.type === "Identifier" && CONVERTERS.has(callee.name);
}

/**
 * Whether `node`'s value is an arithmetic operand, a comparison operand, or a returned value,
 * looking up through wrappers and conversion calls.
 */
function flowsIntoUse(node: Expr): boolean {
  let current: Expr = node;
  walkUp: for (let parent = current.parent; parent !== undefined; current = parent, parent = parent.parent) {
    if (WRAPPERS.has(parent.type)) continue;
    switch (parent.type) {
      case "UnaryExpression":
        if (UNARY_ARITHMETIC.has(parent.operator)) return true;
        break;
      case "BinaryExpression":
        if (ARITHMETIC.has(parent.operator) || COMPARISON.has(parent.operator)) return true;
        break;
      case "ConditionalExpression":
        if (parent.test === current) break walkUp;
        break;
      case "CallExpression":
        if (!parent.arguments.includes(current as TSESTree.CallExpressionArgument) || !converterCall(parent)) {
          break walkUp;
        }
        break;
      case "SequenceExpression":
        if (parent.expressions.at(-1) !== current) break walkUp;
        break;
      case "AssignmentExpression":
        if (parent.right !== current) break walkUp;
        if (COMPOUND_ARITHMETIC.has(parent.operator)) return true;
        break;
      case "ReturnStatement":
        return parent.argument === current;
      case "ArrowFunctionExpression":
        return parent.expression && parent.body === current;
      default:
        break walkUp;
    }
  }
  return false;
}

/** Whether `comment` is the only thing on its start line, so it can mark the line below. */
function standalone(comment: TSESTree.Comment, lines: readonly string[]): boolean {
  const text = lines[comment.loc.start.line - 1] ?? "";
  return text.slice(0, comment.loc.start.column).trim() === "";
}

/** 1-based line of `offset` in `content`. */
function lineAt(content: string, offset: number): number {
  return content.slice(0, offset).split("\n").length;
}

/** The line of `??` or `||`, which may sit after a multi-line left-hand side. */
function operatorLine(node: TSESTree.LogicalExpression, content: string): number {
  const between = content.slice(node.left.range[1], node.right.range[0]);
  return lineAt(content, node.left.range[1] + Math.max(between.indexOf(node.operator), 0));
}

/** A `default-ok:` comment with a non-empty reason, on this line or a standalone line above. */
function decided(comments: readonly TSESTree.Comment[], lines: readonly string[], line: number): boolean {
  return comments.some((comment) => {
    const match = MARKER.exec(comment.value);
    if (match === null) return false;
    const reason = (match[1] ?? "").replace(/\*\/\s*$/, "").trim();
    if (reason === "") return false;
    if (comment.loc.start.line === line) return true;
    return comment.loc.end.line === line - 1 && standalone(comment, lines);
  });
}

/** Whether a marker covers the start, the operator, or the fallback of `node`. */
function marked(
  comments: readonly TSESTree.Comment[],
  lines: readonly string[],
  node: TSESTree.LogicalExpression,
  content: string,
): boolean {
  const spots = new Set([node.loc.start.line, operatorLine(node, content), node.right.loc.start.line]);
  return [...spots].some((line) => decided(comments, lines, line));
}

export default {
  id: "no-silent-default",
  type: "check",
  category: "conventions",
  ast: true,
  tests: "exclude",
  scold:
    'A silent default (`?? 0`, `|| 0`, `?? false`, `?? []`, `?? ""`) turns unread or missing into a plausible value.',
  guidance: [
    "Keep unread distinct from a real zero, false, empty list or empty string: `Measured<T> | Unread`, or throw, so the caller handles the gap.",
    "If the fallback is the contract, record the decision: `// default-ok: absent means none by contract`. A bare `// default-ok:` with no reason still flags.",
    "Do not fold a missing read into `?? 0` or `|| 0` before arithmetic, a comparison or a return: the result looks measured, and nothing downstream can tell.",
  ],
  check(ctx) {
    const lines = ctx.file.content.split("\n");
    const comments = ctx.ast().program.comments ?? [];
    walk(ctx.ast().program, (node) => {
      if (node.type !== "LogicalExpression" || !silentDefault(node) || !flowsIntoUse(node)) return;
      const { line, column } = node.loc.start;
      if (marked(comments, lines, node, ctx.file.content)) return;
      ctx.violated(line, column + 1, (lines[line - 1] ?? "").trim());
    });
    return ctx.checked();
  },
} satisfies Rule;
