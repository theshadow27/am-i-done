import { z } from "zod";

import { listFiles, matchesAny } from "./engine/files.js";
import { bunfigTest, SPEC } from "./spec-cache.js";

/**
 * Test classes: `[tests.unit]`, `[tests.integration]` and `[tests.e2e]` in done.toml.
 *
 * With none configured nothing here applies, and `test` runs the whole suite. With any, each class
 * is a stage of its own in place of `test`, and every spec file must belong to exactly one: a spec no
 * class claims would otherwise stop running the day the split lands, with every stage green.
 */

export const TEST_CLASSES = ["unit", "integration", "e2e"] as const;
export type TestClass = (typeof TEST_CLASSES)[number];

const globs = z.array(z.string().min(1));

const classShape = (timeoutSeconds: number, testTimeoutMs: number) => ({
  /** The class's spec files. */
  files: globs.min(1),
  /** Spec files `files` matches that another class owns (`["**\/*.int.spec.ts"]`). */
  exclude: globs.default([]),
  /** The stage's wall-clock limit. 0 disables it. */
  timeout_seconds: z.number().int().nonnegative().default(timeoutSeconds),
  /** Each test's limit (`bun test --timeout`), unless the test sets its own. */
  test_timeout_ms: z.number().int().positive().default(testTimeoutMs),
  /** Measure coverage here even where bunfig.toml does not turn it on. */
  coverage: z.boolean().default(false),
});

export const testsSchema = z
  .strictObject({
    unit: z
      .strictObject({
        ...classShape(60, 5_000),
        rules: z
          .strictObject({
            "no-spawn-in-unit-tests": z
              .strictObject({
                /** What else starts processes: packages by name, project files by path or glob. */
                helpers: globs.default([]),
              })
              .prefault({}),
          })
          .prefault({}),
      })
      .optional(),
    integration: z.strictObject(classShape(300, 30_000)).optional(),
    e2e: z.strictObject(classShape(900, 120_000)).optional(),
  })
  .prefault({});

export type TestsConfig = z.output<typeof testsSchema>;
export type ClassConfig = NonNullable<TestsConfig[TestClass]>;

/** The classes done.toml configures, in the order they run. */
export const configuredClasses = (tests: TestsConfig): TestClass[] => TEST_CLASSES.filter((c) => tests[c]);

/** Whether `path` is a spec file `config` claims. */
export const inClass = (config: ClassConfig, path: string): boolean =>
  SPEC.test(path) && matchesAny(config.files, path) && !matchesAny(config.exclude, path);

/**
 * The project's spec files: the names Bun picks up, less what bunfig.toml's `[test] root` and
 * `pathIgnorePatterns` keep from it (another runner's specs), which `bun test` never ran either.
 */
export function specFiles(listed: readonly string[], root: string): string[] {
  const { root: scanned, pathIgnorePatterns } = bunfigTest(root);
  const base = typeof scanned === "string" ? scanned.replace(/^\.\/?|\/+$/g, "") : "";
  const ignored = [pathIgnorePatterns].flat().filter((p): p is string => typeof p === "string");
  // Bun drops a file when a pattern matches it or any directory above it.
  const dropped = (path: string) =>
    path.split("/").some((_, i, parts) => matchesAny(ignored, parts.slice(0, i + 1).join("/")));
  return listed.filter((p) => SPEC.test(p) && (base === "" || p.startsWith(`${base}/`)) && !dropped(p));
}

/** A helper entry that names project files, not a package. */
const namesFiles = (helper: string): boolean => /^\.|[*{]|\.[cm]?[jt]sx?$/.test(helper);
export const helperGlob = (helper: string): string => helper.replace(/^\.\//, "");

export interface Assignment {
  /** Each configured class's spec files. */
  specs: ReadonlyMap<TestClass, readonly string[]>;
  /** Specs in no class or in several, classes with no specs, and helpers that name no file. */
  problems: string[];
}

/** Put every spec file in its class, and say what does not fit. */
export function assignSpecs(root: string, tests: TestsConfig): Assignment {
  const listed = listFiles(root);
  const classes = configuredClasses(tests);
  const specs = new Map<TestClass, string[]>(classes.map((c) => [c, []]));
  const problems: string[] = [];
  for (const path of specFiles(listed, root)) {
    const owners = classes.filter((c) => inClass(tests[c] as ClassConfig, path));
    for (const owner of owners) specs.get(owner)?.push(path);
    if (owners.length === 0)
      problems.push(`${path} is in no test class, so nothing runs it: add it to one class's \`files\``);
    if (owners.length > 1)
      problems.push(`${path} is in ${owners.join(" and ")}: narrow \`files\`, or \`exclude\` it from all but one`);
  }
  for (const c of classes)
    if (specs.get(c)?.length === 0)
      problems.push(`[tests.${c}] matches no spec file (${tests[c]?.files.join(", ")}): fix \`files\`, or delete it`);
  const helpers = tests.unit?.rules["no-spawn-in-unit-tests"].helpers ?? [];
  for (const helper of helpers)
    if (namesFiles(helper) && !listed.some((p) => matchesAny([helperGlob(helper)], p)))
      problems.push(`[tests.unit.rules.no-spawn-in-unit-tests] helpers: "${helper}" matches no file`);
  return { specs, problems };
}
