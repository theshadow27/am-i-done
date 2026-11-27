import { position, type Rule, snippetAt } from "../engine/rule.ts";

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A cycle makes load order matter: one module of it sees another half-initialised, and the bug
 * appears or vanishes as imports are reordered. Type-only imports are not edges; they never run.
 */
export default {
  id: "no-import-cycles",
  type: "check",
  category: "architecture",
  scold: "These modules import each other in a cycle.",
  guidance: [
    "Move what both sides need into a module neither imports from.",
    "Or invert one edge: pass the dependency in, or have one side register with the other.",
    "An import used only for types can be `import type`, which is not part of the cycle.",
  ],
  check(ctx) {
    const graph = ctx.graph();
    const path = ctx.file.relativePath;
    for (const cycle of graph.cycles()) {
      if (cycle[0] !== path) continue;
      const next = cycle[1] ?? path;
      const specifier = graph.via(path, next) ?? "";
      const { content } = ctx.file;
      const offset = Math.max(0, content.search(new RegExp(`["'\`]${escapeRegExp(specifier)}["'\`]`)));
      const { line, column } = position(content, offset);
      ctx.violated(line, column, `${[...cycle, path].join(" → ")}  ${snippetAt(content, offset)}`);
    }
    return ctx.checked();
  },
} satisfies Rule;
