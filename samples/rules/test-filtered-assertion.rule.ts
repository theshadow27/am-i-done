import { type Rule, type TSESTree, walk } from "am-i-done";

/**
 * `expect(items.filter(isBad)).toHaveLength(0)` proves that nothing matches the filter, which is
 * only the claim the test means to make when the filter is the whole definition of "bad". An item
 * the predicate has a blind spot for passes unseen, and a predicate that matches nothing at all
 * (a renamed field, a typo) makes the test pass forever. Assert on the collection itself, so what
 * is wrong shows in the failure: compare it to the expected array, or assert each item.
 *
 * Flagged: `expect(<x>.filter(...))` or `expect(<x>.filter(...).length)` with an emptiness
 * matcher: `toHaveLength(0)`, `toEqual([])`, `toStrictEqual([])`, `toBe(0)` (length form only).
 * Deliberately not caught: `.not` forms, `.some`/`.find`, a filter stored in a variable first, and
 * non-empty expectations such as `toHaveLength(2)`, which do pin the filter down.
 */
const isEmptyArray = (node: TSESTree.Node | undefined): boolean =>
  node?.type === "ArrayExpression" && node.elements.length === 0;

const isZero = (node: TSESTree.Node | undefined): boolean => node?.type === "Literal" && node.value === 0;

const isFilterCall = (node: TSESTree.Node): boolean =>
  node.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  node.callee.property.type === "Identifier" &&
  node.callee.property.name === "filter";

/** `xs.filter(...)` -> "items"; `xs.filter(...).length` -> "length"; anything else undefined. */
function filtered(arg: TSESTree.Node): "items" | "length" | undefined {
  if (isFilterCall(arg)) return "items";
  const isLength =
    arg.type === "MemberExpression" && arg.property.type === "Identifier" && arg.property.name === "length";
  return isLength && isFilterCall(arg.object) ? "length" : undefined;
}

function emptinessMatcher(matcher: string, argument: TSESTree.Node | undefined, form: "items" | "length"): boolean {
  if (matcher === "toHaveLength") return form === "items" && isZero(argument);
  if (matcher === "toEqual" || matcher === "toStrictEqual") return form === "items" && isEmptyArray(argument);
  return matcher === "toBe" && form === "length" && isZero(argument);
}

export default {
  id: "test-filtered-assertion",
  type: "check",
  category: "testing",
  ast: true,
  tests: "only",
  scold: "An empty-result assertion on a `.filter(...)`, which cannot see anything the predicate does not match.",
  guidance: [
    "Assert on the whole collection: `expect(rows).toEqual([...])`, or `expect(rows.map((r) => r.status)).toEqual([...])`.",
    'If the point is that no item has a property, assert it for each: `for (const row of rows) expect(row.status).toBe("ok");`.',
    "Add a check that the collection is not empty, so a predicate that matches nothing cannot pass.",
  ],
  check(ctx) {
    const lines = ctx.file.content.split("\n");
    walk(ctx.ast().program, (node) => {
      if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression") return;
      const { object, property } = node.callee;
      if (object.type !== "CallExpression" || object.callee.type !== "Identifier" || object.callee.name !== "expect") {
        return;
      }
      const [arg] = object.arguments;
      const form = arg && filtered(arg);
      if (!form || property.type !== "Identifier") return;
      if (!emptinessMatcher(property.name, node.arguments[0], form)) return;
      const { line, column } = node.loc.start;
      ctx.violated(line, column + 1, (lines[line - 1] ?? "").trim());
    });
    return ctx.checked();
  },
} satisfies Rule;
