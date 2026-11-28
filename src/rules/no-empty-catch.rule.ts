import { jsxIn, maskNonCode } from "../engine/mask.js";
import { position, type Rule, snippetAt } from "../engine/rule.js";

// A block holding nothing, or only empty comments; and `.catch` handed a function that does nothing.
// Matched over the whole text, since a comment inside the block is what makes it not empty, and kept
// only where the match starts in code: a comment or a string that quotes one is not one.
const EMPTY =
  /\bcatch\s*(?:\([^)]*\))?\s*\{(?:\s|\/\*[\s*]*\*\/|\/\/[ \t]*\n)*\}|\.catch\(\s*(?:\(\s*\w*\s*\)|\w+)\s*=>\s*(?:\{\s*\}|undefined|void 0|null)\s*\)|\.catch\(\s*(?:async\s+)?function\s*\w*\s*\([^)]*\)\s*\{\s*\}\s*\)/g;

export default {
  id: "no-empty-catch",
  type: "check",
  category: "conventions",
  scold: "An empty catch swallows the error, and whatever went wrong goes on silently.",
  guidance: [
    "Handle the error, or rethrow it. Returning `null` or `undefined` is still swallowing it, unless the caller treats that value as the failure.",
    "If ignoring it is correct, say why in a comment inside the block: `catch { /* ENOENT: already gone */ }`,",
    "or inside the handler: `.catch(() => { /* best effort: the cache is rebuilt on read */ })`, or before the value it returns: `.catch(() => /* absent means not cached */ null)`.",
  ],
  check(ctx) {
    const { content } = ctx.file;
    const code = maskNonCode(content, { jsx: jsxIn(ctx.file.ext) });
    for (const match of content.matchAll(EMPTY)) {
      if (code[match.index] !== content[match.index]) continue;
      const { line, column } = position(content, match.index);
      ctx.violated(line, column, snippetAt(content, match.index));
    }
    return ctx.checked();
  },
} satisfies Rule;
