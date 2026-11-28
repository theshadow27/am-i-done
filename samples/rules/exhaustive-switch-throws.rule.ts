import { type Rule, type TSESTree, walk } from "am-i-done";

/**
 * `default: x satisfies never` proves at compile time that every member of a union is handled, and
 * does nothing at run time. The value that reaches that branch is the one the types said could not
 * exist: a field parsed from JSON, a message from an older client, a plugin built against another
 * version. With only the type check, the switch falls through and the program carries on as if
 * the value had been handled. Pair the proof with a throw, or with a call that throws.
 *
 * Any call in the default clause counts as the runtime half, since the usual shape is
 * `assertNever(x)`; the rule cannot tell that a call does throw. Deliberately not caught: an
 * exhaustive `if`/`else` chain ending the same way, and a switch whose guard sits after it. A
 * function declared inside the clause is not run by the clause, so it does not count either, and
 * a nested switch is judged by its own `default`.
 */
const isFunction = (node: TSESTree.Node): boolean =>
  node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";

/** `x satisfies never` or `const _: never = x`. */
const provesExhaustive = (node: TSESTree.Node): boolean =>
  (node.type === "TSSatisfiesExpression" && node.typeAnnotation.type === "TSNeverKeyword") ||
  (node.type === "VariableDeclarator" && node.id.typeAnnotation?.typeAnnotation.type === "TSNeverKeyword");

/** Whether `node` runs when the clause does: not inside a function or another switch's clause. */
function runsWithClause(node: TSESTree.Node, clause: TSESTree.SwitchCase): boolean {
  for (let up = node.parent; up !== undefined && up !== clause; up = up.parent) {
    if (isFunction(up) || up.type === "SwitchCase") return false;
  }
  return true;
}

export default {
  id: "exhaustive-switch-throws",
  type: "check",
  category: "conventions",
  ast: true,
  tests: "exclude",
  scold: "A `satisfies never` default clause that does nothing at run time, so an unexpected value falls through.",
  guidance: [
    "Throw after the proof: `default: { x satisfies never; throw new Error('unhandled'); }`.",
    "Or call a helper that throws and takes `never`: `default: return assertNever(x);`.",
    "If the value really can arrive from outside the types, say so and handle it: return an error result rather than continuing.",
  ],
  check(ctx) {
    const lines = ctx.file.content.split("\n");
    walk(ctx.ast().program, (clause) => {
      if (clause.type !== "SwitchCase" || clause.test !== null) return;
      let proof: TSESTree.Node | undefined;
      let guarded = false;
      for (const statement of clause.consequent) {
        walk(statement, (node) => {
          if (!runsWithClause(node, clause)) return;
          if (node.type === "ThrowStatement" || node.type === "CallExpression") guarded = true;
          if (proof === undefined && provesExhaustive(node)) proof = node;
        });
      }
      if (proof === undefined || guarded) return;
      const { line, column } = proof.loc.start;
      ctx.violated(line, column + 1, (lines[line - 1] ?? "").trim());
    });
    return ctx.checked();
  },
} satisfies Rule;
