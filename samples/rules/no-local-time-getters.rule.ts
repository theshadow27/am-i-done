import { type Rule, type TSESTree, walk } from "am-i-done";

/**
 * `date.getMonth()`, `date.getHours()` and their siblings read the calendar of the process's time
 * zone, which on a server is whatever the host happens to run: UTC in most containers and clouds,
 * the developer's own zone on a laptop. Code that asks "which day is this?" with them gives one
 * answer in tests on the laptop and another in production. An evening event in New York is already
 * tomorrow in UTC, so a deadline, a season boundary or a daily report rolls over hours early, and
 * only for the users west of UTC. The same goes for building a date from its fields
 * (`new Date(2026, 2, 1)`, midnight where the process is) and for formatting one with
 * `toLocaleDateString()` and no `timeZone`.
 *
 * Flagged, in server code only (SERVER_GLOBS below; a browser's zone is the user's, which is
 * usually what it means):
 * - a call to a local-calendar getter or setter: `getFullYear`, `getYear`, `getMonth`, `getDate`,
 *   `getDay`, `getHours`, `getMinutes` and the `set` twins. The `getUTC*` methods say which
 *   calendar they read and are fine, as are seconds and milliseconds, which no zone shifts.
 * - `new Date(year, month, ...)`: two or more arguments are fields on the local calendar.
 *   `new Date(ms)`, `new Date(isoString)` and `Date.UTC(...)` are fine.
 * - `toLocaleString`, `toLocaleDateString` or `toLocaleTimeString` with no options, or with an
 *   options object literal that has no `timeZone`. Options held in a variable are not followed.
 *
 * It reads syntax, not types: a method of the same name on something that is not a `Date` (a
 * calendar widget's `getDay()`) is flagged too. Suppress that line with the reason.
 */

/** Where the process zone is the host's, not the user's. Edit to match your layout. */
const SERVER_GLOBS = ["src/server/**/*.{ts,tsx,mts,cts}", "**/*.server.{ts,tsx,mts,cts}"];

const LOCAL_FIELD = /^[gs]et(?:FullYear|Year|Month|Date|Day|Hours|Minutes)$/;
const LOCALE_FORMAT = new Set(["toLocaleString", "toLocaleDateString", "toLocaleTimeString"]);

const memberName = (node: TSESTree.Node): string | undefined =>
  node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier"
    ? node.property.name
    : undefined;

/** An options object literal that sets `timeZone`, or one passed as anything but a literal. */
function namesZone(options: TSESTree.Node | undefined): boolean {
  if (options === undefined) return false;
  if (options.type !== "ObjectExpression") return true;
  return options.properties.some(
    (p) =>
      p.type === "SpreadElement" ||
      (p.type === "Property" &&
        ((p.key.type === "Identifier" && p.key.name === "timeZone") ||
          (p.key.type === "Literal" && p.key.value === "timeZone"))),
  );
}

function readsProcessZone(node: TSESTree.Node): boolean {
  if (node.type === "NewExpression")
    return node.callee.type === "Identifier" && node.callee.name === "Date" && node.arguments.length >= 2;
  if (node.type !== "CallExpression") return false;
  const name = memberName(node.callee) ?? "";
  if (LOCAL_FIELD.test(name)) return true;
  return LOCALE_FORMAT.has(name) && !namesZone(node.arguments[1]);
}

export default {
  id: "no-local-time-getters",
  type: "check",
  category: "conventions",
  ast: true,
  tests: "exclude",
  files: SERVER_GLOBS,
  scold: "Reads or builds a date in the server's time zone, which differs between the laptop and production.",
  guidance: [
    "Say which zone you mean. For UTC, use the `getUTC*`/`setUTC*` methods and `Date.UTC(...)`.",
    "For a user's or a business's zone, read the fields through `Intl.DateTimeFormat` with `timeZone` set, or a zone-aware date library, and pass the zone explicitly.",
    "Format with `toLocaleDateString(locale, { timeZone })`.",
    "Never fix this by setting `TZ` for the process or the test suite: that hides the bug until the code runs somewhere else.",
  ],
  check(ctx) {
    const lines = ctx.file.content.split("\n");
    walk(ctx.ast().program, (node) => {
      if (!readsProcessZone(node)) return;
      const { line, column } = node.loc.start;
      ctx.violated(line, column + 1, (lines[line - 1] ?? "").trim());
    });
    return ctx.checked();
  },
} satisfies Rule;
