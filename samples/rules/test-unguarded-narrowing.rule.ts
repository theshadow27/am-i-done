import { type Rule, type TSESTree, walk } from "am-i-done";

/**
 * `if (result.kind === "ok") { expect(result.value)... }` asserts nothing when the guard is false:
 * if the code under test starts returning the wrong variant, the block is skipped and the test
 * stays green. The guard exists to narrow the type, and the fix is to make the discriminant itself
 * an assertion, before the block, so a wrong variant fails.
 *
 * Flagged: an `if` that compares a member expression to a literal with `===` or `==`, has no
 * `else`, and holds an `expect` call, when the enclosing function has no earlier `expect` of that
 * same member expression. Deliberately not caught: guards on a bare identifier or a call result,
 * `&&` conditions, `switch` narrowing, guards inside a loop or an iteration callback (`forEach`,
 * `map`, `filter`, ...) that are meant to skip some elements, and environment guards, whose object
 * is `process`, `Bun` or `import.meta` rather than a value the test computed (`if (process.platform
 * === "darwin")` skips a platform, not a wrong result). An `expect(x.kind)` for a different object
 * does not count, and neither does one inside the guard, which is skipped along with everything
 * else in it.
 */
const isFunction = (node: TSESTree.Node): boolean =>
  node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";

const isExpectCall = (node: TSESTree.Node): node is TSESTree.CallExpression =>
  node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "expect";

const LOOPS: ReadonlySet<string> = new Set([
  "ForStatement",
  "ForOfStatement",
  "ForInStatement",
  "WhileStatement",
  "DoWhileStatement",
]);
const ITERATORS: ReadonlySet<string> = new Set([
  "forEach",
  "map",
  "filter",
  "flatMap",
  "some",
  "every",
  "reduce",
  "find",
]);

/** Does the guard sit in a loop, or in a callback handed to an iteration method, within its own function? */
function inIteration(guard: TSESTree.Node): boolean {
  let node: TSESTree.Node = guard;
  while (node.parent && !isFunction(node)) {
    node = node.parent;
    if (LOOPS.has(node.type)) return true;
  }
  const call = node.parent;
  if (call?.type !== "CallExpression" || !call.arguments.includes(node as TSESTree.CallExpressionArgument)) {
    return false;
  }
  const { callee } = call;
  return (
    callee.type === "MemberExpression" && callee.property.type === "Identifier" && ITERATORS.has(callee.property.name)
  );
}

/** `process.platform`, `Bun.env.CI` and `import.meta.main`: the environment, not the code under test. */
function isEnvironment(member: TSESTree.MemberExpression): boolean {
  let root: TSESTree.Node = member;
  while (root.type === "MemberExpression") root = root.object;
  return (
    root.type === "MetaProperty" || (root.type === "Identifier" && (root.name === "process" || root.name === "Bun"))
  );
}

/** The discriminant of `x.kind === "a"` (either order), or undefined for any other condition. */
function discriminant(test: TSESTree.Expression): TSESTree.MemberExpression | undefined {
  if (test.type !== "BinaryExpression" || (test.operator !== "===" && test.operator !== "==")) return undefined;
  const [left, right] = [test.left, test.right];
  if (left.type === "MemberExpression" && right.type === "Literal") return left;
  if (right.type === "MemberExpression" && left.type === "Literal") return right;
  return undefined;
}

export default {
  id: "test-unguarded-narrowing",
  type: "check",
  category: "testing",
  ast: true,
  tests: "only",
  scold:
    "An `expect` inside an `if` on a discriminant that nothing asserts, so a wrong variant skips it and the test passes.",
  guidance: [
    'Assert the discriminant first: `expect(result.kind).toBe("ok");`, then narrow.',
    'TypeScript still needs the guard to narrow: keep it, or use `if (result.kind !== "ok") throw new Error(...)`.',
    'Or drop the guard and assert the whole value: `expect(result).toEqual({ kind: "ok", value: 1 });`.',
  ],
  check(ctx) {
    const { program } = ctx.ast();
    const code = ctx.file.content;
    const text = (node: TSESTree.Node): string => code.slice(node.range[0], node.range[1]);
    walk(program, (node) => {
      if (node.type !== "IfStatement" || node.alternate) return;
      const member = discriminant(node.test);
      if (member === undefined || isEnvironment(member) || inIteration(node)) return;
      const guarded = node;
      let hasExpect = false;
      walk(guarded.consequent, (inner) => {
        if (isExpectCall(inner)) hasExpect = true;
      });
      if (!hasExpect) return;
      let scope: TSESTree.Node = guarded;
      while (scope.parent && !isFunction(scope)) scope = scope.parent;
      const wanted = text(member);
      let asserted = false;
      walk(scope, (inner) => {
        const [arg] = isExpectCall(inner) ? inner.arguments : [];
        if (arg && inner.range[1] <= guarded.range[0] && text(arg) === wanted) asserted = true;
      });
      if (asserted) return;
      const { line, column } = guarded.loc.start;
      ctx.violated(line, column + 1, (code.split("\n")[line - 1] ?? "").trim());
    });
    return ctx.checked();
  },
} satisfies Rule;
