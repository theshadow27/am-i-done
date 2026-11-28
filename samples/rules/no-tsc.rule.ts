import type { Rule, RuleContext } from "am-i-done";

/**
 * A `tsc` command word: not `tsc-alias` or `tsconfig`, and not `tsc.json`. A path such as
 * `node_modules/.bin/tsc` counts, and so does `bunx tsc` or `npx tsc`.
 */
const TSC = /(?<![\w@-])(?<!\brun\s+)tsc(?![\w.-])/;

/**
 * Once `bun check` is the project's type check, a second checker is a second answer: `tsc` and
 * `bun check` disagree on edge cases, CI runs one and a developer runs the other, and the
 * `typescript` package comes back as a dependency to maintain. This rule notices `tsc` returning
 * through a package.json script or a CI workflow step.
 *
 * Deliberately not caught: a `typescript` dependency on its own. Other tools import it
 * (typescript-eslint, typedoc, a bundler plugin), and a package that is never run as `tsc` does no
 * harm sitting there; to chase it, run `bun pm why typescript`. Also not caught: `tsc` inside a
 * shell script a script calls, a script that runs a script named `tsc`, and any other language.
 * In a workflow only the text of a line is read, so a `name:` that mentions `tsc` is left alone, and
 * so is a comment.
 */
export default {
  id: "no-tsc",
  type: "check",
  category: "config",
  files: ["package.json", "**/package.json", ".github/workflows/*.yml", ".github/workflows/*.yaml"],
  scold: "`tsc` is back where `bun check` is the type check.",
  guidance: [
    "Replace the `tsc` call with `bun check` in the package.json script or the workflow step.",
    "Drop the `typescript` devDependency only if nothing else needs it; `bun pm why typescript` says.",
    "Keep a `tsconfig.json`; `bun check` reads it.",
  ],
  check(ctx) {
    const { content, ext } = ctx.file;
    if (ext === "json") return packageJson(ctx, content);
    content.split("\n").forEach((text, i) => {
      const line = text.replace(/(?:^|\s)#.*$/, "");
      if (/^\s*(?:-\s+)?name:/.test(line)) return;
      const column = line.search(TSC);
      if (column !== -1) ctx.violated(i + 1, column + 1, text.trim());
    });
    return ctx.checked();
  },
} satisfies Rule;

function packageJson(ctx: RuleContext, content: string) {
  let scripts: unknown;
  try {
    scripts = (JSON.parse(content) as { scripts?: unknown }).scripts;
  } catch {
    return ctx.skipped();
  }
  if (typeof scripts !== "object" || scripts === null) return ctx.checked();
  const from = Math.max(0, content.indexOf('"scripts"'));
  for (const [name, command] of Object.entries(scripts)) {
    if (typeof command !== "string" || !TSC.test(command)) continue;
    const offset = content.indexOf(`"${name}"`, from);
    const before = content.slice(0, offset);
    ctx.violated(before.split("\n").length, offset - before.lastIndexOf("\n"), `"${name}": "${command}"`);
  }
  return ctx.checked();
}
