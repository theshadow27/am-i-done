import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import type { Stage } from "am-i-done";
import { tmpDir } from "am-i-done/tmp";

/**
 * A global coverage threshold lets one file fall while another rises, and lets a new file arrive
 * untested. This stage keeps a committed floor per file (`coverage-floor.json`) for line and
 * function coverage. A file below its floor fails. A file above it is a warning ("raise the floor"),
 * so gains are locked in instead of eroding later. `--update` rewrites the floors upward only.
 *
 * A file the floor file does not list yet is held to the `default` entry of that file, else to
 * DEFAULT_FLOOR below: that is the knob for how strict new code must be.
 *
 * What it does not catch, on purpose:
 * - Only files in the lcov report are compared. Bun reports the files the specs loaded, so a module
 *   no spec imports has no row and no floor. Pair this with an orphan check.
 * - Floors are percentages rounded down to a tenth. A big file can lose lines unnoticed while its
 *   percentage holds.
 * - Entries for files that no longer appear are ignored when comparing and dropped by `--update`.
 * - Arguments other than `--update` go to `bun test`, but `--update` refuses to run with them: a run
 *   of some specs sees only some files and would rewrite the floor file without the rest.
 * - It runs the whole suite again, on top of the built-in `test` stage (see modes below).
 */

export interface Floor {
  lines: number;
  functions: number;
}
export type Coverage = Map<string, Floor>;
export interface FloorFile {
  default?: Floor;
  files: Record<string, Floor>;
}

/** What a file not yet in coverage-floor.json must reach, unless the file sets its own `default`. */
export const DEFAULT_FLOOR: Floor = { lines: 80, functions: 80 };
const FLOOR_FILE = "coverage-floor.json";
const TEST_FILE = /\.(spec|test)\.[cm]?tsx?$|(^|\/)(node_modules|fixtures)\//;

const percent = (hit: number, found: number) => (found === 0 ? 100 : (hit / found) * 100);
/** Rounded down to a tenth, so a floor taken from a run never exceeds that run. */
const floorOf = (value: number) => Math.floor(value * 10 + 1e-9) / 10;

/** Per-file line and function percentages from lcov text. Paths are made relative to `root`. */
export function parseLcov(text: string, root = ""): Coverage {
  const out: Coverage = new Map();
  for (const record of text.split("end_of_record").slice(0, -1)) {
    // default-ok: a missing lcov capture is an empty field, not an unread measurement
    const field = (key: string) => new RegExp(`^${key}:(.*)$`, "m").exec(record)?.[1]?.trim() ?? "";
    const file = field("SF");
    if (file === "") continue;
    // default-ok: a missing lcov count is zero hits in that record
    const count = (key: string) => Number(field(key) || 0);
    out.set(isAbsolute(file) && root ? relative(root, file) : file, {
      lines: percent(count("LH"), count("LF")),
      functions: percent(count("FNH"), count("FNF")),
    });
  }
  return out;
}

export function readFloors(path: string): FloorFile {
  if (!existsSync(path)) return { files: {} };
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<FloorFile>;
  return { ...(parsed.default ? { default: parsed.default } : {}), files: parsed.files ?? {} };
}

const floorFor = (floors: FloorFile, file: string): Floor => floors.files[file] ?? floors.default ?? DEFAULT_FLOOR;

/** Below a floor fails; above one (to the tenth) is worth raising. */
export function compare(actual: Coverage, floors: FloorFile): { failures: string[]; warnings: string[] } {
  const failures: string[] = [];
  const warnings: string[] = [];
  for (const [file, got] of [...actual].sort(([a], [b]) => a.localeCompare(b))) {
    const floor = floorFor(floors, file);
    for (const metric of ["lines", "functions"] as const) {
      const have = floorOf(got[metric]);
      const note = `${file}: ${metric} ${have}% (floor ${floor[metric]}%)`;
      if (have < floor[metric]) failures.push(`${note}${floors.files[file] ? "" : ", a new file"}`);
      else if (have > floor[metric]) warnings.push(`${note}: raise the floor`);
    }
  }
  return { failures, warnings };
}

/** The floors after a run that passed: each one the higher of its old value and this run's. */
export function raise(actual: Coverage, floors: FloorFile): FloorFile {
  const files: Record<string, Floor> = {};
  for (const [file, got] of [...actual].sort(([a], [b]) => a.localeCompare(b))) {
    const floor = floorFor(floors, file);
    files[file] = {
      lines: Math.max(floor.lines, floorOf(got.lines)),
      functions: Math.max(floor.functions, floorOf(got.functions)),
    };
  }
  return { ...(floors.default ? { default: floors.default } : {}), files };
}

export default {
  id: "coverage-ratchet",
  description: "Per-file coverage stays at or above its committed floor",
  phase: "test",
  // Not pre-commit: the built-in test stage is skipped there on purpose, and this would run the suite.
  modes: ["default", "pre-push", "ci"],
  cores: "max",
  command: async ({ root, args, env }) => {
    const update = args.includes("--update");
    if (update && args.length > 1)
      return { success: false, error: "--update needs the whole suite: run it without other arguments" };
    using dir = tmpDir();
    const proc = Bun.spawn(
      [
        process.execPath,
        "test",
        "--coverage",
        "--coverage-reporter=lcov",
        `--coverage-dir=${dir.path}`,
        ...args.filter((a) => a !== "--update"),
      ],
      { cwd: root, env, stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    if (code !== 0) return { success: false, error: `bun test exited ${code}`, output: `${out}${err}` };

    const lcov = join(dir.path, "lcov.info");
    const actual = new Map(
      [...parseLcov(existsSync(lcov) ? readFileSync(lcov, "utf8") : "", root)].filter(([f]) => !TEST_FILE.test(f)),
    );
    if (actual.size === 0) return { success: false, error: "the coverage report has no source files" };

    const path = join(root, FLOOR_FILE);
    const floors = readFloors(path);
    const { failures, warnings } = compare(actual, floors);
    if (failures.length > 0)
      return {
        success: false,
        error: `${failures.length} floor(s) missed`,
        output: failures.join("\n"),
        warnings,
      };
    if (!update) return { success: true, output: `${actual.size} file(s) at or above their floors`, warnings };
    writeFileSync(path, `${JSON.stringify(raise(actual, floors), null, 2)}\n`);
    return { success: true, output: `${FLOOR_FILE} updated for ${actual.size} file(s)` };
  },
  onFailure: [
    "Add specs for the file named above; do not lower its floor.",
    "After a gain, run `bun run am-i-done --only coverage-ratchet -- --update` and commit coverage-floor.json.",
  ],
} satisfies Stage;
