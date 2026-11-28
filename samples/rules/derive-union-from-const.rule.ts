import { type Rule, type TSESTree, walk } from "am-i-done";

/**
 * A union of string literals written out beside an `as const` array of the same strings is two
 * lists that must be edited together. They are not: someone adds a value to the array, the type
 * keeps the old members, and the compiler reports nothing until a caller trips on it. Derive one
 * from the other: `type Kind = (typeof KINDS)[number]`.
 *
 * Flagged, within one file (a type alias, or a union written as the type of a field, parameter, return
 * or variable): a union of two or more strings that all appear in an array, and a
 * union that contains every string of an array (suggest `(typeof KINDS)[number] | "extra"`).
 * Deliberately not caught: a union and array in different files, since matching them needs the
 * import graph, which is out of scope here; a union that is only partly in the array; and arrays
 * holding anything but string literals. A deliberate subset is better written
 * `Extract<Kind, "a" | "b">`, which this rule does not flag. A union nested in another type (a
 * generic argument, `("a" | "b")[]`) is not checked. `as const satisfies T` counts as `as const`.
 */
/** `[...] as const`, as written in the source. */
function asConstArray(node: TSESTree.Expression): TSESTree.ArrayExpression | undefined {
  if (node.type === "TSSatisfiesExpression") return asConstArray(node.expression);
  if (node.type !== "TSAsExpression" || node.expression.type !== "ArrayExpression") return undefined;
  const type = node.typeAnnotation;
  const isConst =
    type.type === "TSTypeReference" && type.typeName.type === "Identifier" && type.typeName.name === "const";
  return isConst ? node.expression : undefined;
}

/** The strings of a list made only of string literals, or undefined if anything else is in it. */
function stringsOf(nodes: ReadonlyArray<TSESTree.Node | null>): Set<string> | undefined {
  const strings = new Set<string>();
  for (const node of nodes) {
    if (node?.type !== "Literal" || typeof node.value !== "string") return undefined;
    strings.add(node.value);
  }
  return strings.size > 0 ? strings : undefined;
}

/** A union that is the whole body of a type alias, or the whole type of a field, parameter or variable. */
function isDeclaredType(node: TSESTree.TSUnionType): boolean {
  const parent = node.parent;
  return parent?.type === "TSTypeAliasDeclaration" || parent?.type === "TSTypeAnnotation";
}

export default {
  id: "derive-union-from-const",
  type: "check",
  category: "conventions",
  ast: true,
  tests: "exclude",
  scold: "A string-literal union that repeats the members of an `as const` array in the same file.",
  guidance: [
    "Derive the type from the array, so there is one list: `type Kind = (typeof KINDS)[number]`.",
    "If the union adds members the array lacks, write `type Kind = (typeof KINDS)[number] | 'extra'`.",
    "If it is meant to be a subset, write `Extract<Kind, 'a' | 'b'>` so it still follows the array.",
  ],
  check(ctx) {
    const lines = ctx.file.content.split("\n");
    const arrays: Array<Set<string>> = [];
    const unions: Array<{ union: TSESTree.TSUnionType; strings: Set<string> }> = [];
    walk(ctx.ast().program, (node) => {
      if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init) {
        const array = asConstArray(node.init);
        const strings = array && stringsOf(array.elements);
        if (strings) arrays.push(strings);
      } else if (node.type === "TSUnionType" && isDeclaredType(node)) {
        const members = node.types.map((member) => (member.type === "TSLiteralType" ? member.literal : null));
        const strings = stringsOf(members);
        if (strings) unions.push({ union: node, strings });
      }
    });
    for (const { union, strings } of unions) {
      const repeats = arrays.some((array) => {
        const inArray = [...strings].every((value) => array.has(value));
        const holdsAll = [...array].every((value) => strings.has(value));
        return (inArray && strings.size >= 2) || (holdsAll && array.size >= 2);
      });
      if (!repeats) continue;
      const { line, column } = union.loc.start;
      ctx.violated(line, column + 1, (lines[line - 1] ?? "").trim());
    }
    return ctx.checked();
  },
} satisfies Rule;
