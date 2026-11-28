import { type Rule, type TSESTree, walk } from "am-i-done";

/**
 * Bun backs `process.env` with the real environment: a lookup reads it, and a spawned child gets a
 * copy of it. Replacing it (`process.env = { ...process.env, A: "1" }`, or redefining the
 * property) leaves any other holder of the old object looking at stale values, and children and
 * later reads can silently stop seeing changes made through one object or the other. Setting or
 * deleting a single key changes the real environment and is fine, as is handing a fresh copy to one
 * child through its `env` option.
 *
 * Not caught: an alias (`const p = process; p.env = {}`), `Object.assign(process, { env })`, and a
 * destructuring target (`({ env: process.env } = x)`). Those are rare, and the AST walk stays small.
 */
const propName = (member: TSESTree.MemberExpression): string | undefined => {
  const { property, computed } = member;
  if (!computed && property.type === "Identifier") return property.name;
  if (computed && property.type === "Literal" && typeof property.value === "string") return property.value;
  return undefined;
};

const isProcess = (node: TSESTree.Node): boolean =>
  (node.type === "Identifier" && node.name === "process") ||
  (node.type === "MemberExpression" &&
    node.object.type === "Identifier" &&
    node.object.name === "globalThis" &&
    propName(node) === "process");

const isProcessEnv = (node: TSESTree.Node): boolean =>
  node.type === "MemberExpression" && isProcess(node.object) && propName(node) === "env";

/** `Object.defineProperty(process, "env", ...)`, or the same on `Reflect`. */
const redefinesEnv = (node: TSESTree.CallExpression): boolean => {
  const { callee, arguments: args } = node;
  if (callee.type !== "MemberExpression" || callee.object.type !== "Identifier") return false;
  if (callee.object.name !== "Object" && callee.object.name !== "Reflect") return false;
  const [target, key] = args;
  return (
    propName(callee) === "defineProperty" &&
    target !== undefined &&
    isProcess(target) &&
    key?.type === "Literal" &&
    key.value === "env"
  );
};

export default {
  id: "no-process-env-reassign",
  type: "check",
  category: "conventions",
  ast: true,
  scold: "Replacing `process.env` swaps out the live environment object instead of changing it.",
  guidance: [
    'Set the key you mean: `process.env.NAME = "value"`, or `delete process.env.NAME`.',
    "To give one child a different environment, pass `env: { ...process.env, NAME: value }` to the spawn call.",
    "In a spec, set the keys in `beforeEach` and restore them in `afterEach`, rather than swapping the object.",
  ],
  check(ctx) {
    const lines = ctx.file.content.split("\n");
    const report = (node: TSESTree.Node) => {
      const { line, column } = node.loc.start;
      ctx.violated(line, column + 1, (lines[line - 1] ?? "").trim());
    };
    walk(ctx.ast().program, (node) => {
      if (node.type === "AssignmentExpression" && isProcessEnv(node.left)) report(node);
      else if (node.type === "CallExpression" && redefinesEnv(node)) report(node);
    });
    return ctx.checked();
  },
} satisfies Rule;
