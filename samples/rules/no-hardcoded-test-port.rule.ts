import { type Rule, type TSESTree, walk } from "am-i-done";

/**
 * A fixed port in a test is a global resource. Two spec files running in parallel, or a leftover
 * server from the last run, collide on it and fail in ways that are hard to reproduce. Bind port 0
 * and read the real port back (`server.port`, `address().port`).
 *
 * Flags, in test files only: a nonzero literal `port` property in an object passed straight to
 * `serve`, `listen` or `createServer`; a nonzero literal first argument to `.listen(...)`; and a
 * variable set to a nonzero literal that the same file later hands to one of those calls, as a
 * `port` property value or as the `.listen(...)` argument, when its name has `port` as a whole word
 * (`port`, `wsPort`, `port2`, `myHTTPPort`, `HTTP_PORT`). `transport = 8080` and `portfolio = 1` do
 * not count. A `port` field in a plain data object or a mock (`{ host: "example.com", port: 5432 }`),
 * and a port variable that is only compared or parsed (`expect(parse(url).port).toBe(port)`), are
 * left alone: that is a value being described, not a socket being bound.
 *
 * Not caught: `new SomeServer({ port: 8080 })`, a port held in a template string or a URL, a port
 * that arrives through a constant defined in another file, and a port variable bound through a
 * helper this rule does not know as a server call.
 */
const SERVER_CALLS: ReadonlySet<string> = new Set(["serve", "listen", "createServer"]);

const isFixedPort = (node: TSESTree.Node | null | undefined): boolean =>
  node?.type === "Literal" && typeof node.value === "number" && node.value !== 0;

/** `serve`, or the property of `Bun.serve` and `server.listen`. */
const calleeName = (callee: TSESTree.Node): string | undefined => {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
    return callee.property.name;
  }
  return undefined;
};

/** Does `name` contain `port` as a whole word, splitting on case changes (`myHTTPPort`), underscores and digits? */
const hasPortWord = (name: string): boolean =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([A-Za-z])([0-9])|([0-9])([A-Za-z])/g, "$1$3 $2$4")
    .split(/[\s_]+/)
    .some((word) => word.toLowerCase() === "port");

const isPortProperty = (node: TSESTree.Node): node is TSESTree.Property =>
  node.type === "Property" &&
  ((node.key.type === "Identifier" && node.key.name === "port") ||
    (node.key.type === "Literal" && node.key.value === "port"));

/** What a server call binds: the node to report and the value it takes, from its options object or first argument. */
interface Slot {
  node: TSESTree.Node;
  value: TSESTree.Node;
}

const portSlots = (call: TSESTree.CallExpression): Slot[] => {
  const name = calleeName(call.callee);
  if (name === undefined || !SERVER_CALLS.has(name)) return [];
  const found: Slot[] = [];
  for (const arg of call.arguments) {
    if (arg.type !== "ObjectExpression") continue;
    for (const prop of arg.properties) if (isPortProperty(prop)) found.push({ node: prop, value: prop.value });
  }
  const [first] = call.arguments;
  if (name === "listen" && first) found.push({ node: first, value: first });
  return found;
};

/** `const wsPort = 4000` and `port = 4000`: the declared name and the node to report. */
const portVariable = (node: TSESTree.Node): { name: string; node: TSESTree.Node } | undefined => {
  let name: string | undefined;
  let value: TSESTree.Node | null | undefined;
  if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
    name = node.id.name;
    value = node.init;
  } else if (node.type === "AssignmentExpression" && node.operator === "=" && node.left.type === "Identifier") {
    name = node.left.name;
    value = node.right;
  }
  return name !== undefined && hasPortWord(name) && isFixedPort(value) ? { name, node } : undefined;
};

export default {
  id: "no-hardcoded-test-port",
  type: "check",
  category: "testing",
  ast: true,
  tests: "only",
  scold: "A fixed port in a test collides with parallel runs and leftover servers.",
  guidance: [
    "Bind port 0 (`Bun.serve({ port: 0 })`, `server.listen(0)`) so the OS picks a free one.",
    "Read the bound port back (`server.port`, or `address().port`) and build URLs from it.",
    "If a port must be passed around, take it as a parameter instead of a module constant.",
  ],
  check(ctx) {
    const lines = ctx.file.content.split("\n");
    const report = (node: TSESTree.Node) => {
      const { line, column } = node.loc.start;
      ctx.violated(line, column + 1, (lines[line - 1] ?? "").trim());
    };
    const program = ctx.ast().program;
    const bound = new Set<string>();
    walk(program, (node) => {
      if (node.type !== "CallExpression") return;
      for (const { node: at, value } of portSlots(node)) {
        if (isFixedPort(value)) report(at);
        else if (value.type === "Identifier") bound.add(value.name);
      }
    });
    walk(program, (node) => {
      const variable = portVariable(node);
      if (variable !== undefined && bound.has(variable.name)) report(variable.node);
    });
    return ctx.checked();
  },
} satisfies Rule;
