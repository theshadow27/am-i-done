import { jsxIn, maskNonCode } from "../engine/mask.js";
import { position, type Rule, snippetAt } from "../engine/rule.js";

const AS_ANY = /\bas\s+any\b/g;
/**
 * A linter that already flags `as any` is waived where the project means the cast. Biome's
 * `noExplicitAny` uses `biome-ignore`; `bun lint` uses `eslint-disable-next-line` for
 * `@typescript-eslint/no-explicit-any`, and oxlint's comment means the same. A waiver with no
 * reason counts for nothing. Asking for a second waiver on the same line would say nothing new.
 */
const BIOME_WAIVER = /biome-ignore\s+lint\/suspicious\/noExplicitAny\s*:\s*\S/;
const LINT_WAIVER =
  /(?:eslint|oxlint)-disable-next-line\b[^\n]*\b(?:@typescript-eslint\/)?no-explicit-any\b[^\n]*--\s*\S/;

export default {
  id: "no-as-any",
  type: "check",
  category: "conventions",
  scold: "`as any` switches the type checker off for everything downstream of the cast.",
  guidance: [
    "Give the value its real type, or narrow it with a type guard.",
    "For data from outside (JSON, env, files), parse it with a schema instead of asserting a shape.",
    "If two types truly do not line up, `as unknown as T` at least says so where it happens.",
  ],
  check(ctx) {
    const { content } = ctx.file;
    const lines = content.split("\n");
    for (const match of maskNonCode(content, { jsx: jsxIn(ctx.file.ext) }).matchAll(AS_ANY)) {
      const { line, column } = position(content, match.index);
      const before = lines.slice(0, line - 1).findLast((l) => l.trim() !== "") ?? "";
      if (!BIOME_WAIVER.test(before) && !LINT_WAIVER.test(before)) {
        ctx.violated(line, column, snippetAt(content, match.index));
      }
    }
    return ctx.checked();
  },
} satisfies Rule;
