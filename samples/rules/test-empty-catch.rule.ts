import { type Rule, type TSESTree, walk } from "am-i-done";

/**
 * `try { await run(); } catch (error) { log(error); }` in a test passes whether or not `run`
 * throws, so a test written to check a failure checks nothing. The same goes for a catch that
 * only records the error, or does something else with it, and never asserts on it. `no-empty-catch`
 * covers an empty block anywhere; this one covers any catch in a test that makes no assertion.
 * "In a test" means inside the callback of `test` or `it`, including `.only`, `.skip` and
 * `.each(...)` forms. A catch in a hook (`afterEach`, `beforeAll`) or in a helper outside a test is
 * cleanup or fallback code, and is left alone.
 *
 * A catch is fine when it holds an `expect(...)` call or rethrows with `throw`. Deliberately not
 * caught: `.catch(...)` handlers on promises, and a helper that asserts for you (a call other than
 * `expect` is not recognized as an assertion), so name the helper's assertion with `expect` or
 * rethrow.
 */
/** `test`, `it`, `test.only`, `test.each(table)`, `test.concurrent.each(table)`. */
const isTestCallee = (callee: TSESTree.Node): boolean => {
  if (callee.type === "Identifier") return callee.name === "test" || callee.name === "it";
  if (callee.type === "MemberExpression") return isTestCallee(callee.object);
  return callee.type === "CallExpression" && isTestCallee(callee.callee);
};

const isTestCallback = (node: TSESTree.Node): boolean => {
  const call = node.parent;
  return (
    (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") &&
    call?.type === "CallExpression" &&
    call.arguments.includes(node) &&
    isTestCallee(call.callee)
  );
};

const inTest = (node: TSESTree.Node): boolean => {
  for (let up = node.parent; up; up = up.parent) if (isTestCallback(up)) return true;
  return false;
};

export default {
  id: "test-empty-catch",
  type: "check",
  category: "testing",
  ast: true,
  tests: "only",
  scold: "A `catch` in a test that asserts nothing, so the test passes when the code throws.",
  guidance: [
    "To expect a failure, use `await expect(run()).rejects.toThrow(...)` or `expect(() => run()).toThrow(...)`.",
    "To inspect the error, assert on it inside the catch: `expect(error).toBeInstanceOf(ParseError)`.",
    "Put `expect.assertions(1)` first, or fail after the `try` body, so a call that does not throw fails the test too.",
  ],
  check(ctx) {
    const lines = ctx.file.content.split("\n");
    walk(ctx.ast().program, (clause) => {
      if (clause.type !== "CatchClause" || !inTest(clause)) return;
      let asserts = false;
      walk(clause.body, (node) => {
        if (node.type === "ThrowStatement") asserts = true;
        if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "expect") {
          asserts = true;
        }
      });
      if (asserts) return;
      const { line, column } = clause.loc.start;
      ctx.violated(line, column + 1, (lines[line - 1] ?? "").trim());
    });
    return ctx.checked();
  },
} satisfies Rule;
