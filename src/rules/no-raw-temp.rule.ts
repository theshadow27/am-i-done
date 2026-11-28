import { join } from "node:path";
import { maskComments, maskNonCode } from "../engine/mask.ts";
import { position, type Rule, snippetAt } from "../engine/rule.ts";

/** The helper itself: the one file allowed to make temp directories by hand. */
const OWNER = join(import.meta.dir, "..", "tmp.ts");
const CALLS = /\b(?:mkdtemp|mkdtempSync|mkdtempDisposable|mkdtempDisposableSync|tmpdir)\s*\(/g;
const ALIAS = /\btmpdir\s+as\s+([A-Za-z_$][\w$]*)/g;
/**
 * A `/tmp/...` literal is a temp file only where something is made there: handed to a call that
 * writes, or set as a child's working or temp directory. Elsewhere it is just a path (a test input,
 * an expected value), and nothing is created. A path held in a variable and written later is
 * beyond a pattern.
 */
const SINKS =
  "mkdir|mkdirSync|writeFile|writeFileSync|appendFile|appendFileSync|open|openSync|createWriteStream|cp|cpSync|copyFile|copyFileSync|rename|renameSync|symlink|symlinkSync|Bun\\.write";
const LITERALS = new RegExp(
  `\\b(?:${SINKS})\\s*\\(\\s*["'\`]\\/tmp\\/|\\b(?:cwd|TMPDIR|TMP|TEMP)\\s*:\\s*["'\`]\\/tmp\\b|\\bmktemp\\b`,
  "g",
);

/**
 * Temp directories made by hand leak: a spec that throws before its cleanup, or a run that is
 * killed, leaves them behind, and nothing ever looks again. They have reached hundreds of GB before
 * anyone noticed. `am-i-done/tmp` makes every one owned, removed with its scope, and reaped after a
 * kill.
 */
export default {
  id: "no-raw-temp",
  type: "check",
  category: "testing",
  files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
  scold: "Make temp files with am-i-done/tmp, so they are removed even when the run is not.",
  guidance: [
    'Specs: `using dir = tmpDir("name-")` (or `tmpScope()` for several), from "am-i-done/tmp".',
    "Code that runs outside specs uses the same helper; what a scope misses goes at exit, and a killed process's leftovers on the next run.",
    'Add `preload = ["am-i-done/tmp/preload"]` under [test] in bunfig.toml to sweep at the start and end of every test run.',
    "A child process that needs a temp dir gets one passed in (its TMPDIR set to `dir.path`), not a hard-coded /tmp path.",
    "A project with a temp helper of its own exempts that one file: // doing-it-wrong-ignore-file no-raw-temp: <why> (#123)",
  ],
  check(ctx) {
    if (ctx.file.path === OWNER) return ctx.skipped();
    const { content } = ctx.file;
    const code = maskNonCode(content);
    const aliases = [...code.matchAll(ALIAS)].map((m) => m[1] as string);
    const calls = aliases.length > 0 ? new RegExp(`${CALLS.source}|\\b(?:${aliases.join("|")})\\s*\\(`, "g") : CALLS;
    const offsets = [...code.matchAll(calls), ...maskComments(content).matchAll(LITERALS)].map((m) => m.index);
    for (const offset of offsets.sort((a, b) => a - b)) {
      const { line, column } = position(content, offset);
      ctx.violated(line, column, snippetAt(content, offset));
    }
    return ctx.checked();
  },
} satisfies Rule;
