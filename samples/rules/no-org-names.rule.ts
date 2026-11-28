import type { Rule } from "am-i-done";

/**
 * Edit this list: the organisations, domains and customers that must not appear in this repo.
 * These are placeholders; put your own here. A space matches any run of whitespace.
 */
const NAMES = ["Acme Widgets", "acme-widgets.com", "Initech"];

/** The rule's own file holds the list, so it is the one file that may name them. */
const OWNER = /(?:^|\/)no-org-names\.rule\.ts$/;

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");

/** Whole words, so a name inside a longer word is left alone. */
const MATCH = new RegExp(`(?<![\\w])(?:${NAMES.map(literal).join("|")})(?![\\w])`, "gi");

/**
 * A public repository, a white-label product and a set of test data share one failure: a real
 * customer's name written into a comment, a string or a fixture is published, shipped to the next
 * customer, or sits in a screenshot, and nobody notices because it reads like any other word.
 * Fake data stays fake when the checker, not a reviewer, refuses the real name.
 *
 * Deliberately not caught: names split by a hyphen, underscore or camel case (`acme-widgets`
 * against "Acme Widgets"), misspellings, names inside images or binary files, and anything that is
 * not in NAMES, which is a list somebody has to keep.
 */
export default {
  id: "no-org-names",
  type: "check",
  category: "conventions",
  files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,json,md}"],
  scold: "A real organisation, domain or customer name in code, a comment, a string or a fixture.",
  guidance: [
    "In tests and docs use `example.com`, `example.org` and `Example Corp`, which are reserved for this.",
    "Config that needs the real name reads it from the environment or a file that is not published.",
    "Add a new name to NAMES in this rule so the next one is caught too.",
  ],
  check(ctx) {
    if (OWNER.test(ctx.file.relativePath)) return ctx.skipped();
    const { content } = ctx.file;
    for (const match of content.matchAll(MATCH)) {
      const before = content.slice(0, match.index);
      const lineStart = before.lastIndexOf("\n") + 1;
      const end = content.indexOf("\n", match.index);
      ctx.violated(
        before.split("\n").length,
        match.index - lineStart + 1,
        content.slice(lineStart, end === -1 ? undefined : end).trim(),
      );
    }
    return ctx.checked();
  },
} satisfies Rule;
