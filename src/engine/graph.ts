import { dirname, join, normalize, relative } from "node:path";

import { type FileMeta, SCRIPT_EXTENSION_ORDER } from "./rule.js";

/**
 * The project's import graph: which project file imports which.
 *
 * Edges come from each file's import specifiers (`FileMeta.imports`, Bun's native scanner, which
 * leaves out `import type`: a cycle through types alone never runs). A relative specifier resolves
 * against the loaded files the way TypeScript's bundler resolution does (extension, `.js` written for
 * `.ts`, `index`); a bare one (a workspace package) through Bun's resolver, kept only when it lands
 * on a project file. Packages in node_modules are not part of the graph.
 */
export interface ImportGraph {
  /** Each file's resolved imports, as relative paths. */
  readonly edges: ReadonlyMap<string, readonly string[]>;
  /** Files that import `file`. */
  importers(file: string): string[];
  /** The specifier `from` wrote for its import of `to`. */
  via(from: string, to: string): string | undefined;
  /** `file` and everything it imports, transitively. */
  closure(file: string): Set<string>;
  /** Every cycle, as the files in it, each list starting at its first file in sort order and following imports. */
  cycles(): string[][];
}

const EXTENSIONS = SCRIPT_EXTENSION_ORDER.map((e) => `.${e}`);
const JS_TO_TS: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/** The project file a relative `specifier` written in `from` names, if any. */
export function resolveRelative(
  from: string,
  specifier: string,
  files: Pick<ReadonlySet<string>, "has">,
): string | undefined {
  const base = normalize(join(dirname(from), specifier.split(/[?#]/)[0] as string));
  const ext = EXTENSIONS.find((e) => base.endsWith(e));
  const candidates = [
    base,
    ...(ext === undefined ? [] : (JS_TO_TS[ext] ?? []).map((ts) => base.slice(0, -ext.length) + ts)),
    ...EXTENSIONS.map((e) => base + e),
    ...EXTENSIONS.map((e) => join(base, `index${e}`)),
  ];
  return candidates.find((path) => files.has(path));
}

/** One resolved import: the project file it landed on, and the specifier as written. */
export interface ResolvedImport {
  to: string;
  specifier: string;
}

/**
 * Each file's resolved imports. An import may land on any path in `known` (default: the files), so
 * a caller can make imported data (`./data.json`) a node without parsing it.
 */
export function resolveImports(
  root: string,
  files: ReadonlyMap<string, FileMeta>,
  known: ReadonlySet<string> = new Set(files.keys()),
): Map<string, ResolvedImport[]> {
  // Resolution depends only on the directory and the specifier, and most files share both.
  const resolved = new Map<string, string | undefined>();
  const resolveBare = (file: FileMeta, specifier: string): string | undefined => {
    const key = `${dirname(file.path)}\0${specifier}`;
    if (resolved.has(key)) return resolved.get(key);
    let found: string | undefined;
    try {
      const path = relative(root, Bun.resolveSync(specifier, dirname(file.path)));
      found = known.has(path) ? path : undefined;
    } catch {
      found = undefined;
    }
    resolved.set(key, found);
    return found;
  };
  const out = new Map<string, ResolvedImport[]>();
  for (const file of files.values()) {
    const seen = new Set<string>();
    const edges: ResolvedImport[] = [];
    for (const specifier of file.imports) {
      const to = specifier.startsWith(".")
        ? resolveRelative(file.relativePath, specifier, known)
        : resolveBare(file, specifier);
      if (to === undefined || seen.has(to)) continue;
      seen.add(to);
      edges.push({ to, specifier });
    }
    edges.sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
    out.set(file.relativePath, edges);
  }
  return out;
}

/** The graph from already-resolved imports, so a cache can restore one without parsing. */
export function graphFromResolved(resolved: ReadonlyMap<string, readonly ResolvedImport[]>): ImportGraph {
  const edges = new Map<string, string[]>();
  const written = new Map<string, string>();
  for (const [from, list] of resolved) {
    const targets: string[] = [];
    for (const edge of list) {
      const key = `${from}\0${edge.to}`;
      if (written.has(key)) continue;
      written.set(key, edge.specifier);
      targets.push(edge.to);
    }
    edges.set(from, targets);
  }
  // A rule asks once per file; the answers do not change within a run.
  let cycles: string[][] | undefined;
  let importers: Map<string, string[]> | undefined;
  const closures = new Map<string, Set<string>>();
  return {
    edges,
    via: (from, to) => written.get(`${from}\0${to}`),
    importers: (file) => {
      importers ??= invert(edges);
      return [...(importers.get(file) ?? [])];
    },
    closure: (file) => {
      const reached = closures.get(file) ?? reach(edges, file);
      closures.set(file, reached);
      return new Set(reached);
    },
    cycles: () => {
      cycles ??= findCycles(edges);
      return cycles.map((cycle) => [...cycle]);
    },
  };
}

/**
 * The graph over `files`. An import may land on any path in `known` (default: the files), so a
 * caller can make imported data (`./data.json`) a node without parsing it.
 */
export function buildGraph(
  root: string,
  files: ReadonlyMap<string, FileMeta>,
  known: ReadonlySet<string> = new Set(files.keys()),
): ImportGraph {
  return graphFromResolved(resolveImports(root, files, known));
}

/** Who imports each file, in the order the files were read. */
function invert(edges: ReadonlyMap<string, readonly string[]>): Map<string, string[]> {
  const from = new Map<string, string[]>();
  for (const [importer, targets] of edges) for (const to of targets) from.set(to, [...(from.get(to) ?? []), importer]);
  return from;
}

function reach(edges: ReadonlyMap<string, readonly string[]>, start: string): Set<string> {
  const seen = new Set([start]);
  const stack = [start];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    for (const to of edges.get(next) ?? []) {
      if (seen.has(to)) continue;
      seen.add(to);
      stack.push(to);
    }
  }
  return seen;
}

/** Strongly connected components (Tarjan, iterative so deep graphs cannot overflow the stack). */
export function components(edges: ReadonlyMap<string, readonly string[]>): string[][] {
  const tarjan = new Tarjan(edges);
  for (const start of [...edges.keys()].sort()) tarjan.from(start);
  return tarjan.found;
}

interface Frame {
  node: string;
  next: number;
}

class Tarjan {
  readonly found: string[][] = [];
  private readonly index = new Map<string, number>();
  private readonly low = new Map<string, number>();
  private readonly onStack = new Set<string>();
  private readonly stack: string[] = [];
  private readonly work: Frame[] = [];

  constructor(private readonly edges: ReadonlyMap<string, readonly string[]>) {}

  from(start: string): void {
    if (this.index.has(start)) return;
    this.open(start);
    for (let frame = this.work.at(-1); frame !== undefined; frame = this.work.at(-1)) this.step(frame);
  }

  private open(node: string): void {
    this.index.set(node, this.index.size);
    this.low.set(node, this.index.size - 1);
    this.stack.push(node);
    this.onStack.add(node);
    this.work.push({ node, next: 0 });
  }

  /** Follow the frame's next edge, or, with none left, close it. */
  private step(frame: Frame): void {
    const to = this.edges.get(frame.node)?.[frame.next++];
    if (to === undefined) this.close(frame);
    else if (!this.index.has(to)) this.open(to);
    else if (this.onStack.has(to)) this.lower(frame.node, this.index.get(to) as number);
  }

  private close(frame: Frame): void {
    this.work.pop();
    const parent = this.work.at(-1);
    if (parent !== undefined) this.lower(parent.node, this.low.get(frame.node) as number);
    if (this.low.get(frame.node) !== this.index.get(frame.node)) return;
    const component: string[] = [];
    for (let member = this.stack.pop(); member !== undefined; member = this.stack.pop()) {
      this.onStack.delete(member);
      component.push(member);
      if (member === frame.node) break;
    }
    this.found.push(component.sort());
  }

  private lower(node: string, value: number): void {
    this.low.set(node, Math.min(this.low.get(node) as number, value));
  }
}

/** Each cycle as a path through its component, from its first file back to it. */
export function findCycles(edges: ReadonlyMap<string, readonly string[]>): string[][] {
  return components(edges)
    .filter((c) => c.length > 1 || (edges.get(c[0] as string) ?? []).includes(c[0] as string))
    .map((component) => pathWithin(edges, new Set(component), component[0] as string))
    .sort((a, b) => (a[0] as string).localeCompare(b[0] as string));
}

/** The shortest path from `start` back to itself inside `members` (breadth first). */
function pathWithin(
  edges: ReadonlyMap<string, readonly string[]>,
  members: ReadonlySet<string>,
  start: string,
): string[] {
  const previous = new Map<string, string>();
  const queue = [start];
  let found: string[] | undefined;
  for (let at = queue.shift(); at !== undefined && found === undefined; at = queue.shift()) {
    const targets = edges.get(at) ?? [];
    if (targets.includes(start)) found = trace(previous, at);
    for (const to of targets) {
      if (members.has(to) && to !== start && !previous.has(to)) {
        previous.set(to, at);
        queue.push(to);
      }
    }
  }
  // A component that is a cycle always leads back to its start.
  return found ?? [start];
}

/** The path that reached `end`, from the search's start. */
function trace(previous: ReadonlyMap<string, string>, end: string): string[] {
  const path = [end];
  for (let p = previous.get(end); p !== undefined; p = previous.get(p)) path.unshift(p);
  return path;
}
