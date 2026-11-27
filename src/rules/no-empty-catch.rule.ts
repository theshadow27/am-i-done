import type { Rule } from "../engine/rule.ts";

export default {
  id: "no-empty-catch",
  type: "pattern",
  category: "conventions",
  pattern: /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g,
  scope: "all",
  scold: "An empty catch swallows the error, and whatever went wrong goes on silently.",
  guidance: [
    "Handle the error, rethrow it, or return a value that says it happened.",
    "If ignoring it is correct, say why in a comment inside the block: `catch { /* ENOENT: already gone */ }`.",
  ],
} satisfies Rule;
