import type { Rule } from "../engine/rule.ts";

export default {
  id: "no-empty-catch",
  type: "pattern",
  category: "conventions",
  // A block holding nothing, or only empty comments; and `.catch` handed a function that does nothing.
  pattern:
    /\bcatch\s*(?:\([^)]*\))?\s*\{(?:\s|\/\*[\s*]*\*\/|\/\/[ \t]*\n)*\}|\.catch\(\s*(?:\(\s*\w*\s*\)|\w+)\s*=>\s*(?:\{\s*\}|undefined|void 0|null)\s*\)|\.catch\(\s*(?:async\s+)?function\s*\w*\s*\([^)]*\)\s*\{\s*\}\s*\)/g,
  scope: "all",
  scold: "An empty catch swallows the error, and whatever went wrong goes on silently.",
  guidance: [
    "Handle the error, rethrow it, or return a value that says it happened.",
    "If ignoring it is correct, say why in a comment inside the block: `catch { /* ENOENT: already gone */ }`,",
    "or inside the handler: `.catch(() => { /* best effort: the cache is rebuilt on read */ })`.",
  ],
} satisfies Rule;
