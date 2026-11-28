import { type Rule, type TSESTree, walk } from "am-i-done";

/**
 * A fixed port in a test is a global resource. Two spec files running in parallel, or a leftover
 * server from the last run, collide on it and fail in ways that are hard to reproduce. Bind port 0
 * and read the real port back (`server.port`, `address().port`).
 *
 * Flags, in test files only: a nonzero literal `port` property in an object passed straight to
 * `serve`, `listen` or `createServer`; a nonzero literal first argument to `.listen(...)`; and a
 * variable whose name has `port` as a whole word (`port`, `wsPort`, `HTTP_PORT`) set to a nonzero
 * literal. `transport = 8080` and `portfolio = 1` do not count, and a `port` field in a plain data
 * object or a mock (`{ host: "example.com", port: 5432 }`) is left alone: that is a value being
 * described, not a socket being bound.
 *
 * Not caught: `new SomeServer({ port: 8080 })`, a port held in a template string or a URL, and a
 * port that arrives through a constant defined in another file.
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

/** Does `name` contain `port` as a whole word, splitting on case changes, underscores and digits? */
const hasPortWord = (name: string): boolean =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_]+/)
    .some((word) => word.toLowerCase() === "port");

const isPortProperty = (node: TSESTree.Node): node is TSESTree.Property =>
  node.type === "Property" &&
  ((node.key.type === "Identifier" && node.key.name === "port") ||
    (node.key.type === "Literal" && node.key.value === "port"));

/** The fixed port, if any, in a server call: its options object or its first argument. */
const boundPorts = (call: TSESTree.CallExpression): TSESTree.Node[] => {
  const name = calleeName(call.callee);
  if (name === undefined || !SERVER_CALLS.has(name)) return [];
  const found: TSESTree.Node[] = [];
  for (const arg of call.arguments) {
    if (arg.type !== "ObjectExpression") continue;
    for (const prop of arg.properties) if (isPortProperty(prop) && isFixedPort(prop.value)) found.push(prop);
  }
  const [first] = call.arguments;
  if (name === "listen" && isFixedPort(first)) found.push(first as TSESTree.Node);
  return found;
};

/** `const wsPort = 4000` and `port = 4000`. */
const portVariable = (node: TSESTree.Node): TSESTree.Node | undefined => {
  if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
    return hasPortWord(node.id.name) && isFixedPort(node.init) ? node : undefined;
  }
  if (node.type === "AssignmentExpression" && node.operator === "=" && node.left.type === "Identifier") {
    return hasPortWord(node.left.name) && isFixedPort(node.right) ? node : undefined;
  }
  return undefined;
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
    walk(ctx.ast().program, (node) => {
      if (node.type === "CallExpression") for (const port of boundPorts(node)) report(port);
      const variable = portVariable(node);
      if (variable !== undefined) report(variable);
    });
    return ctx.checked();
  },
} satisfies Rule;
