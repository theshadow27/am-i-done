import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { spawnCaptured, type Stage, type StageOptions, type StageResult } from "am-i-done";
import { tmpFile } from "am-i-done/tmp";

/**
 * `bun test` exits 0 for a spec file that registered nothing: an empty file, one whose tests are all
 * commented out, a `describe` with no `test` in it. The suite stays green and shrinks, and nobody
 * notices until the code that file was meant to guard breaks. This stage runs the suite with a JUnit
 * report and compares the spec files on disk with the files that reported at least one test case.
 *
 * Measured on Bun 1.4.5:
 * - A file that throws while loading (a missing import) or whose `beforeAll` throws makes `bun test`
 *   exit 1 by itself, so those fail without help; this stage only adds the quiet case.
 * - A file that registered nothing is absent from the report, and when nothing at all registered, no
 *   report is written. A missing report therefore means "no file reported", not an error.
 * - A skipped test is still a test case: a file of only `test.skip` counts as having run.
 *
 * Limits: the disk scan mirrors Bun's default discovery (`*.test.*`, `*_test.*`, `*.spec.*`,
 * `*_spec.*`, in any case; js, jsx, ts, tsx, mjs, cjs, mts, cts; no `node_modules`, no dot directories) and
 * honours `root` and `pathIgnorePatterns` from bunfig.toml's `[test]` table. Anything else that
 * changes discovery (a `bun test` argument, a `[test]` setting added in a later Bun) is not known
 * here, so a run with arguments is passed through unchecked.
 */

/** Bun matches the name in any case (`a.Test.ts`), on every file system. */
const SPEC = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/i;
const EVERY_FILE = new Bun.Glob("**/*");

interface Discovery {
  root: string;
  ignore: Bun.Glob[];
}

/** `root` and `pathIgnorePatterns` from bunfig.toml, which decide what Bun scans. */
function discovery(projectRoot: string): Discovery | string {
  const path = join(projectRoot, "bunfig.toml");
  if (!existsSync(path)) return { root: projectRoot, ignore: [] };
  let table: unknown;
  try {
    table = Bun.TOML.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return `bunfig.toml does not parse: ${error instanceof Error ? error.message : String(error)}`;
  }
  const test = typeof table === "object" && table !== null && "test" in table ? table.test : undefined;
  const settings = typeof test === "object" && test !== null ? (test as Record<string, unknown>) : {};
  const root = typeof settings["root"] === "string" ? join(projectRoot, settings["root"]) : projectRoot;
  const patterns = [settings["pathIgnorePatterns"]].flat().filter((p): p is string => typeof p === "string");
  return { root, ignore: patterns.map((p) => new Bun.Glob(p)) };
}

/** A pattern ignores a path when it matches the path or any directory above it. */
function ignored(path: string, ignore: Bun.Glob[]): boolean {
  const parts = path.split("/");
  const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  return ignore.some((glob) => prefixes.some((prefix) => glob.match(prefix)));
}

/** Spec files Bun would pick up, as paths relative to the project root (how the report names them). */
function specsOnDisk(projectRoot: string, found: Discovery): string[] {
  const files: string[] = [];
  for (const file of EVERY_FILE.scanSync({ cwd: found.root })) {
    if (!SPEC.test(file)) continue;
    const path = relative(projectRoot, join(found.root, file));
    if (!file.split("/").includes("node_modules") && !ignored(path, found.ignore)) files.push(path);
  }
  return files.sort();
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Files named by a `<testcase file="...">`: the ones that registered something. */
function reportedFiles(xml: string): Set<string> {
  const files = new Set<string>();
  for (const [, value] of xml.matchAll(/<testcase\b[^>]*?\sfile="([^"]*)"/g)) {
    files.add((value ?? "").replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name] ?? "")); // default-ok: an unknown entity is left blank
  }
  return files;
}

async function run(options: StageOptions): Promise<StageResult> {
  const found = discovery(options.root);
  if (typeof found === "string") return { success: false, error: found };
  using report = tmpFile("junit.xml");
  const argv = ["bun", "test", ...options.args, "--reporter=junit", `--reporter-outfile=${report.path}`];
  const r = await spawnCaptured(argv, { cwd: options.root, env: options.env, signal: options.signal });
  if (r.code !== 0) return { success: false, output: r.output, error: r.error ?? `exit code ${r.code ?? r.signal}` };
  if (options.args.length > 0)
    return { success: true, output: `${r.output}\nspecs-ran: skipped, bun test had arguments` };
  const ran = existsSync(report.path) ? reportedFiles(readFileSync(report.path, "utf8")) : new Set<string>();
  const silent = specsOnDisk(options.root, found).filter((file) => !ran.has(file));
  if (silent.length === 0) return { success: true, output: r.output };
  return {
    success: false,
    output: r.output,
    error: `${silent.length} spec file(s) registered no tests:\n${silent.map((f) => `  ${f}`).join("\n")}`,
  };
}

export default {
  id: "specs-ran",
  description: "Every spec file registered at least one test",
  phase: "test",
  modes: ["default", "pre-push", "ci"],
  cores: "max",
  command: run,
  onFailure: [
    "Add the missing tests, or delete the file: an empty or commented-out spec guards nothing.",
    "A file that only holds a `describe` needs a `test` inside it.",
  ],
} satisfies Stage;
