import type { Rule } from "am-i-done";

/**
 * `biome-ignore` silences a lint rule for the next line, `biome-ignore-all` for the whole file, and
 * `biome-ignore-start` until its `-end`. Biome insists on an explanation after the colon, but any
 * words satisfy it ("ok", "false positive"), and nothing says when the exception should go. An
 * agent stuck on a diagnostic reaches for one the way it reaches for `as any`.
 *
 * This holds them to the same bar as a `doing-it-wrong-ignore`: the explanation cites the issue
 * that tracks removing it (`#123` or a URL). It does not judge whether the reason is good; review
 * does that, and the issue makes it findable afterwards. Like Biome, it reads a comment as a
 * suppression only when the comment begins with the word, so prose that mentions one mid-comment is
 * left alone. `biome-ignore-end` closes a range and
 * needs no reason of its own.
 */
export default {
  id: "no-biome-ignore",
  type: "pattern",
  category: "conventions",
  // A suppression comment (Biome reads one only when the comment begins with the word) whose rest
  // of line names no issue (#123) and no URL with a path.
  pattern:
    /(?<=(?:\/\/|\/\*+)[ \t]*)biome-ignore(?:-all|-start)?(?![\w-])(?![^\n]*(?:#[1-9]\d*\b|https?:\/\/[^\s/]+\/\S))/g,
  scope: "comments",
  scold: "A Biome suppression that cites no issue, so nothing says why it is there or when it goes.",
  guidance: [
    "Fix the code: the diagnostic is usually right.",
    "If the rule is wrong for this code, say why and cite the issue: // biome-ignore lint/style/useConst: reassigned in the loop (#123)",
    "If the rule is wrong for a whole kind of file, turn it off for that path in biome.json `overrides`, where review sees it.",
  ],
} satisfies Rule;
