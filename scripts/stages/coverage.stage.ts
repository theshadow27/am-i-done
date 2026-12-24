import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Stage } from "am-i-done";

/**
 * This package holds itself to full line and function coverage. `coverageThreshold` would hold each test
 * class to it alone, so this adds up the reports the two classes leave, and fails on a report or a source
 * file that is missing. In CI only, where both classes run.
 *
 * Bun's report counts functions and does not name them, so what is missing in one class cannot be looked up
 * in the other: one of them has to reach every function of a file by itself.
 */
const CLASSES = ["unit", "integration"];
const SOURCES = new Bun.Glob("{bin,samples,scripts,skills,src,templates}/**/*.ts");

/** Source files that run only in a process of their own, whose coverage nothing measures. */
const UNMEASURED = [
  "bin/*.ts", // two lines each, run by the specs of the CLI
  "scripts/stages/{conflict-markers,no-large-files,orphans,privacy-guard,specs-ran}.stage.ts", // run by this gate
].map((glob) => new Bun.Glob(glob));

interface FileCoverage {
  lines: Map<number, number>;
  everyFunction: boolean;
}

/** Each file of an lcov report. */
export function readReport(text: string): Map<string, FileCoverage> {
  const files = new Map<string, FileCoverage>();
  for (const record of text.split("end_of_record").slice(0, -1)) {
    const count = (key: string) => Number(new RegExp(`^${key}:(\\d+)$`, "m").exec(record)?.[1]);
    const lines = [...record.matchAll(/^DA:(\d+),(\d+)/gm)].map(
      ([, line, hits]) => [Number(line), Number(hits)] as const,
    );
    const path = /^SF:(.*)$/m.exec(record)?.[1];
    if (path !== undefined) files.set(path, { lines: new Map(lines), everyFunction: count("FNH") === count("FNF") });
  }
  return files;
}

/** What keeps `sources` from full coverage over `reports`. */
export function gaps(sources: readonly string[], reports: ReadonlyArray<ReadonlyMap<string, FileCoverage>>): string[] {
  return sources.flatMap((path) => {
    const found = reports.flatMap((report) => report.get(path) ?? []);
    if (found.length === 0) return [`${path}: no spec loads it`];
    const missed = [...new Set(found.flatMap(({ lines }) => [...lines.keys()]))].filter((line) =>
      found.every(({ lines }) => !lines.get(line)),
    );
    if (missed.length > 0) return [`${path}: no spec runs line ${missed.sort((a, b) => a - b).join(", ")}`];
    return found.some((f) => f.everyFunction) ? [] : [`${path}: neither class runs every function by itself`];
  });
}

export default {
  id: "coverage",
  description: "Both test classes together run every line and function",
  phase: "test",
  modes: ["ci"],
  after: ["test"],
  command: async ({ root }) => {
    const paths = CLASSES.map((c) => join(root, "coverage", c, "lcov.info"));
    const reports = paths.map((path) => readReport(existsSync(path) ? readFileSync(path, "utf8") : ""));
    const empty = paths.filter((_, i) => reports[i]?.size === 0);
    if (empty.length > 0) return { success: false, error: `no coverage in ${empty.join(" and ")}` };
    // A declaration file holds nothing that runs.
    const sources = [...SOURCES.scanSync({ cwd: root })].filter(
      (path) => !/\/fixtures\/|\.(?:spec|d)\.ts$/.test(path) && !UNMEASURED.some((glob) => glob.match(path)),
    );
    const missing = gaps(sources, reports);
    if (missing.length === 0) return { success: true, output: `${sources.length} files, every line and function` };
    return { success: false, error: `not covered:\n${missing.map((m) => `  ${m}`).join("\n")}` };
  },
  onFailure: ["Add a spec for what is named above, or restructure it. Excluding it is not a fix."],
} satisfies Stage;
