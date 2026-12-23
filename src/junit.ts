/**
 * What `bun test --reporter=junit` says about each file's cases.
 *
 * Bun's report is regular enough to read tag by tag: every `<`, `>`, `&` and quote inside a name or
 * message is escaped, so a `>` always ends a tag.
 */

/** `unresolved`: the case reached an import or export that does not exist, and stopped there. */
export type CaseStatus = "passed" | "failed" | "skipped" | "unresolved";

export interface ReportedCase {
  /** The `describe` blocks around the case, outermost first, then its own name. */
  path: string[];
  line: number;
  status: CaseStatus;
  /** Why it failed, when Bun says. */
  message?: string;
}

export interface FileReport {
  cases: ReportedCase[];
  /** Why the file did not load. */
  loadError?: string;
  /** The `describe` paths whose `beforeAll` or `afterAll` threw; `[]` is the file itself. Bun leaves out the cases behind one. */
  brokenHooks?: string[][];
}

const TAG = /<(\/?)(testsuite|testcase|failure|skipped)\b([^>]*?)(\/?)>/g;
const ATTRIBUTE = /([\w-]+)="([^"]*)"/g;
const ENTITY: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

const decode = (text: string): string =>
  text.replace(/&(?:#(x?)([\da-f]+)|(\w+));/gi, (whole, hex: string, code: string | undefined, name: string) =>
    code === undefined ? (ENTITY[name] ?? whole) : String.fromCodePoint(Number.parseInt(code, hex ? 16 : 10)),
  );

const attributes = (text: string): Partial<Record<string, string>> =>
  Object.fromEntries([...text.matchAll(ATTRIBUTE)].map((m) => [m[1], decode(m[2] ?? "")]));

const MISSING_EXPORT = /^(?:Export named .* not found in module|Missing 'default' export in module)/;

/** Whether a failure is a module or an export that is not there, rather than the test's own verdict. */
function isUnresolved(type: string | undefined, message: string | undefined, empty: boolean): boolean {
  if (type === "ResolveMessage" || type === "BuildMessage") return true;
  // Bun 1.4 reports a failed `import()` as an Error with neither message nor text; every other
  // failure has one of them.
  if (type === "Error" && message === undefined && empty) return true;
  return type === "SyntaxError" && MISSING_EXPORT.test(message ?? "");
}

/**
 * Each file in the report, by the path Bun gives it (relative to where it ran). A file that did not
 * load is there with a `loadError` under Bun 1.5, and is missing under 1.4.
 */
export function parseJunit(xml: string): Map<string, FileReport> {
  const files = new Map<string, FileReport>();
  const suites: string[] = [];
  let file: FileReport = { cases: [] };
  let current: ReportedCase | undefined;
  for (const [, closing, tag, text = "", selfClosing] of xml.matchAll(TAG)) {
    if (closing) {
      if (tag === "testsuite") suites.pop();
      continue;
    }
    const at = attributes(text);
    if (tag === "testsuite") {
      if (suites.length === 0) {
        file = { cases: [] };
        files.set(at["file"] ?? "", file);
      }
      if (!selfClosing) suites.push(at["name"] ?? "");
    } else if (tag === "testcase") {
      current = {
        path: [...suites.slice(1), at["name"] ?? ""],
        line: Number(at["line"] ?? 0),
        status: "passed",
      };
      // Only a case someone wrote has a line. Bun adds entries of its own for an error outside any
      // case, and for a hook that threw.
      if (at["line"] !== undefined) file.cases.push(current);
    } else if (current !== undefined && tag === "skipped") {
      current.status = "skipped";
    } else if (current !== undefined) {
      const message = at["message"];
      current.status = isUnresolved(at["type"], message, selfClosing === "/") ? "unresolved" : "failed";
      if (message !== undefined) current.message = message;
      if (current.line === 0 && current.path.at(-1) === "(unnamed)")
        file.brokenHooks = [...(file.brokenHooks ?? []), current.path.slice(0, -1)];
      if (current.line === 0 && current.path.length === 1 && current.path[0] === "(unhandled error)")
        file.loadError = message ?? "an error outside any test";
    }
  }
  return files;
}

const SUITE = /<(\/?)testsuite\b([^>]*?)(\/?)>/g;

/** How long each file took, in ms: loading it, its hooks and its cases, added up over any repeats. */
export function fileTimes(xml: string): Map<string, number> {
  const times = new Map<string, number>();
  let depth = 0;
  for (const [, closing, text = "", selfClosing] of xml.matchAll(SUITE)) {
    if (closing) {
      depth--;
      continue;
    }
    // A file's own suite is the outermost. A `describe` inside it adds up cases that ran side by side.
    if (depth === 0) {
      const at = attributes(text);
      times.set(at["file"] ?? "", Number(at["time"]) * 1000);
    }
    if (!selfClosing) depth++;
  }
  return times;
}
