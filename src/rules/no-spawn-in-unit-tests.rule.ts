import { realpathSync, statSync } from "node:fs";
import { dirname, relative } from "node:path";

import { type TSESTree, walk } from "../engine/ast.js";
import { type Binding, type Bindings, bindings, sourceName, staticKey, staticString } from "../engine/bindings.js";
import { matchesAny } from "../engine/files.js";
import { resolveRelative } from "../engine/graph.js";
import { type Rule, type RuleContext, snippetAt } from "../engine/rule.js";
import { helperGlob } from "../test-classes.js";

/**
 * What an expression is, as far as starting processes goes: the global object, the `bun` module (or
 * global), `node:worker_threads`, something that starts a process, or the `Worker` constructor.
 */
type Meaning = "global" | "bun" | "threads" | "spawn" | "worker";

const GLOBALS: Record<string, Meaning> = {
  Bun: "bun",
  Worker: "worker",
  globalThis: "global",
  global: "global",
  self: "global",
  window: "global",
};
const MEMBERS: Partial<Record<Meaning, Record<string, Meaning>>> = {
  global: { Bun: "bun", Worker: "worker" },
  bun: { spawn: "spawn", spawnSync: "spawn", $: "spawn", default: "bun" },
  threads: { Worker: "worker", default: "threads" },
};
const MODULES: Record<string, Meaning> = { bun: "bun", worker_threads: "threads", "node:worker_threads": "threads" };
const CHILD_PROCESS = /^(?:node:)?child_process$/;
/** An alias of an alias of ...: also what ends `const a = a`. */
const MAX_ALIASES = 10;

const own = <T>(table: Record<string, T> | undefined, key: string): T | undefined =>
  table !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;
const member = (of: Meaning | undefined, key: string | undefined): Meaning | undefined =>
  of === undefined || key === undefined ? undefined : own(MEMBERS[of], key);

const LOADERS = new Set(["require", "getBuiltinModule"]);

/** The name a call is made by: `f` of `f()`, `a.f()` and `f()()`. */
function calledAs(callee: TSESTree.Node): string | undefined {
  if (callee.type === "MemberExpression") return staticKey(callee.property, callee.computed);
  return callee.type === "Identifier" ? callee.name : undefined;
}

/** The module `node` loads: `import()`, `require()`, `process.getBuiltinModule()`, `createRequire(…)()`. */
function loaded(node: TSESTree.Node): string | undefined {
  if (node.type === "ImportExpression") return staticString(node.source);
  if (node.type !== "CallExpression") return undefined;
  const { callee } = node;
  const loads =
    callee.type === "CallExpression"
      ? calledAs(callee.callee) === "createRequire"
      : LOADERS.has(calledAs(callee) ?? "");
  return loads ? staticString(node.arguments[0]) : undefined;
}

/** Follows expressions back to the global or module they come from. */
function meanings(names: Bindings) {
  const ofBinding = (binding: Binding, depth: number): Meaning | undefined => {
    if (binding.kind === "other") return undefined;
    if (binding.kind === "value") return binding.keys.reduce<Meaning | undefined>(member, of(binding.init, depth + 1));
    const module = own(MODULES, binding.source);
    return binding.name === "*" ? module : member(module, binding.name);
  };
  const of = (node: TSESTree.Node, depth = 0): Meaning | undefined => {
    if (depth > MAX_ALIASES) return undefined;
    switch (node.type) {
      case "Identifier": {
        const binding = names.lookup(node.name, node);
        return binding === undefined ? own(GLOBALS, node.name) : ofBinding(binding, depth);
      }
      case "MemberExpression":
        return member(of(node.object, depth), staticKey(node.property, node.computed));
      case "AwaitExpression":
        return of(node.argument, depth);
      case "ChainExpression":
      case "TSAsExpression":
      case "TSNonNullExpression":
      case "TSSatisfiesExpression":
      case "TSTypeAssertion":
        return of(node.expression, depth);
      default:
        return own(MODULES, loaded(node) ?? "");
    }
  };
  return of;
}

/**
 * The project file an import lands on. Asked of the disk as well as of the loaded files, and not of
 * the import graph: both of those leave out a helper that `[rules] include` or `exclude` keeps from
 * the rules, and the spec that imports it starts a process all the same.
 */
function target({ file, files }: RuleContext, specifier: string): string | undefined {
  const root = file.path.slice(0, -file.relativePath.length);
  if (specifier.startsWith("."))
    return resolveRelative(file.relativePath, specifier, {
      has: (path) => files.has(path) || statSync(root + path, { throwIfNoEntry: false })?.isFile() === true,
    });
  try {
    // Bun answers with links resolved, and the project may itself have been reached through one.
    const path = relative(realpathSync(root), realpathSync(Bun.resolveSync(specifier, dirname(file.path))));
    return path.startsWith("..") ? undefined : path;
  } catch {
    return undefined; // Not installed, or not a module: it is no project file either way.
  }
}

const installed = (path: string): boolean => /(?:^|\/)node_modules\//.test(path);

/** Whether a module specifier in this file is `node:child_process` or a configured helper. */
function startsProcesses(ctx: RuleContext): (specifier: string) => boolean {
  const helpers = (ctx.testClasses.unit?.rules["no-spawn-in-unit-tests"].helpers ?? []).map(helperGlob);
  return (specifier) => {
    if (CHILD_PROCESS.test(specifier)) return true;
    if (helpers.length === 0) return false;
    if (helpers.some((h) => specifier === h || specifier.startsWith(`${h}/`))) return true;
    const file = target(ctx, specifier);
    if (file === undefined) return false;
    // `**/run.ts` means the project's own; an installed file is matched only by a glob that says so.
    return matchesAny(installed(file) ? helpers.filter(installed) : helpers, file);
  };
}

const isType = (s: TSESTree.ImportClause | TSESTree.ExportSpecifier): boolean =>
  (s.type === "ImportSpecifier" && s.importKind === "type") ||
  (s.type === "ExportSpecifier" && s.exportKind === "type");
/** Every name it lists is a type, so nothing is loaded. An empty list still loads the module. */
const onlyTypes = (specifiers: ReadonlyArray<TSESTree.ImportClause | TSESTree.ExportSpecifier>): boolean =>
  specifiers.length > 0 && specifiers.every(isType);

/** The module a declaration brings in at run time, if it does. */
function declared(node: TSESTree.Node): string | undefined {
  switch (node.type) {
    case "ImportDeclaration":
      return node.importKind === "type" || onlyTypes(node.specifiers) ? undefined : node.source.value;
    case "ExportNamedDeclaration":
      return node.exportKind === "type" || onlyTypes(node.specifiers) ? undefined : staticString(node.source);
    case "ExportAllDeclaration":
      return node.exportKind === "type" ? undefined : node.source.value;
    case "TSExternalModuleReference":
      return (node.parent as TSESTree.TSImportEqualsDeclaration).importKind === "type"
        ? undefined
        : staticString(node.expression);
    default:
      return loaded(node);
  }
}

const WRAPPERS = new Set([
  "ChainExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);
/** `node` with what only TypeScript or `?.` puts around it: `(node as any)`, `node!`. */
function wrapped(node: TSESTree.Node): TSESTree.Node {
  let whole = node;
  while (whole.parent !== undefined && WRAPPERS.has(whole.parent.type)) whole = whole.parent;
  return whole;
}

/** Members of `Bun.$` that only build text. */
const TEXT = new Set(["escape", "braces"]);

/** `Bun.spawn = fake`, `expect(Bun.spawn)` and `Bun.$.escape(text)`: none of them starts anything. */
function startsNothing(node: TSESTree.Node): boolean {
  const whole = wrapped(node);
  const { parent } = whole;
  if (parent?.type === "AssignmentExpression") return parent.left === whole;
  if (parent?.type === "MemberExpression")
    return parent.object === whole && TEXT.has(staticKey(parent.property, parent.computed) ?? "");
  return parent?.type === "CallExpression" && parent.callee.type === "Identifier" && parent.callee.name === "expect";
}

const REPLACES = /^mock(?:Implementation|ReturnValue|ResolvedValue|RejectedValue)(?:Once)?$/;

/** The calls chained on `node`: whether one gives the spy a behaviour, and the whole chain. */
function chained(node: TSESTree.Node): { replaced: boolean; whole: TSESTree.Node } {
  let whole = wrapped(node);
  let replaced = false;
  while (whole.parent?.type === "MemberExpression" && whole.parent.parent.type === "CallExpression") {
    replaced ||= REPLACES.test(staticKey(whole.parent.property, whole.parent.computed) ?? "");
    whole = wrapped(whole.parent.parent);
  }
  return { replaced, whole };
}

/** Whether the spy `call` makes is given a behaviour: in its own chain, or later through the variable it is kept in. */
function isReplaced(call: TSESTree.CallExpression, program: TSESTree.Program, names: Bindings): boolean {
  const { replaced, whole } = chained(call);
  const { parent } = whole;
  let kept: TSESTree.Node | undefined;
  if (parent?.type === "VariableDeclarator") kept = parent.id;
  if (parent?.type === "AssignmentExpression") kept = parent.left;
  if (replaced || kept?.type !== "Identifier") return replaced;
  const { name } = kept;
  const spy = names.lookup(name, kept);
  let later = false;
  walk(program, (node) => {
    later ||=
      node.type === "Identifier" && node.name === name && names.lookup(name, node) === spy && chained(node).replaced;
  });
  return later;
}

/** What a `spyOn(object, "name")` call watches, when both are written out. */
function spiedOn(node: TSESTree.CallExpression): { object: TSESTree.Node; key: string } | undefined {
  const [object, name] = node.arguments;
  const key = calledAs(node.callee) === "spyOn" ? staticString(name) : undefined;
  return object === undefined || key === undefined ? undefined : { object, key };
}

/**
 * A unit spec checks one module's contract. One that starts processes is slow, is starved by
 * whatever else the machine runs, and leaves processes behind when it fails, and it slows the gate
 * for everyone, since unit specs run in every mode.
 *
 * It flags the place a spec gets hold of the ability (the import, `Bun.spawn`, a destructuring), so
 * one spec gives one finding per source and not one per call; `new Worker` is flagged where it runs.
 * What a spec starts through a module of its own is seen only when `helpers` names that module.
 */
export default {
  id: "no-spawn-in-unit-tests",
  type: "check",
  category: "testing",
  testClass: "unit",
  ast: true,
  expected: 0,
  scold: "A unit spec starts no processes and no workers.",
  guidance: [
    "Move the spec to the class for it: rename or move the file so [tests.integration] or [tests.e2e] in done.toml claims it.",
    "Or test the pure function behind the helper: what builds the argv, or what reads the output, needs no process.",
    'A spec that only needs to see spawn called replaces it: `spyOn(Bun, "spawn").mockImplementation(…)`. A bare `spyOn` still starts the process.',
  ],
  check(ctx) {
    const { program } = ctx.ast();
    const names = bindings(program);
    const meaning = meanings(names);
    const banned = startsProcesses(ctx);
    const flag = (node: TSESTree.Node) =>
      ctx.violated(node.loc.start.line, node.loc.start.column + 1, snippetAt(ctx.file.content, node.range[0]));
    /** Each property a destructuring takes that starts a process, however deep. */
    const flagTaken = (pattern: TSESTree.Node, from: Meaning | undefined) => {
      if (pattern.type !== "ObjectPattern" || from === undefined) return;
      for (const p of pattern.properties) {
        if (p.type !== "Property") continue;
        const taken = member(from, staticKey(p.key, p.computed));
        if (taken === "spawn") flag(p);
        else flagTaken(p.value.type === "AssignmentPattern" ? p.value.left : p.value, taken);
      }
    };
    walk(program, (node) => {
      const module = declared(node);
      if (module !== undefined && banned(module)) flag(node);
      const from = module === undefined ? undefined : own(MODULES, module);
      if (node.type === "ExportAllDeclaration") {
        if (from === "bun") flag(node);
      } else if (node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration") {
        for (const s of node.specifiers) if (!isType(s) && member(from, sourceName(s)) === "spawn") flag(s);
      } else if (node.type === "MemberExpression") {
        if (meaning(node) === "spawn" && !startsNothing(node)) flag(node);
      } else if (node.type === "VariableDeclarator" && node.init !== null) {
        flagTaken(node.id, meaning(node.init));
      } else if (node.type === "AssignmentExpression") {
        flagTaken(node.left, meaning(node.right));
      } else if (node.type === "CallExpression") {
        const spied = spiedOn(node);
        if (
          spied !== undefined &&
          member(meaning(spied.object), spied.key) === "spawn" &&
          !isReplaced(node, program, names)
        )
          flag(node);
      } else if (node.type === "NewExpression" && meaning(node.callee) === "worker") flag(node);
    });
    return ctx.checked();
  },
} satisfies Rule;
