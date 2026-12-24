import { readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { basename, join } from "node:path";

import { z } from "zod";

import { discoverSpecs, runsWhenNamed } from "./discover-specs.js";
import { listFiles, matchesAny } from "./engine/files.js";

/**
 * Test classes: `[tests.unit]`, `[tests.integration]` and `[tests.e2e]` in done.toml.
 *
 * With none configured nothing here applies, and `test` runs the whole suite. With any, each class
 * is a stage of its own in place of `test`, and every spec file must belong to exactly one: a spec no
 * class claims would otherwise stop running the day the split lands, with every stage green.
 */

export const TEST_CLASSES = ["unit", "integration", "e2e"] as const;
export type TestClass = (typeof TEST_CLASSES)[number];

/** Over the 6 s that the slowest spec file of this package takes, and under the 10 s that once went unnoticed in it. */
const SLOW_FILE_MS = 8_000;

const globs = z.array(z.string().min(1));

/** A spec file that takes longer is named in a warning, never a failure. 0 turns it off. See slow-files.ts. */
const slowFileMs = (ms: number) => z.number().int().nonnegative().default(ms);

const classShape = (timeoutSeconds: number, testTimeoutMs: number, slowMs: number) => ({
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
  slow_file_ms: slowFileMs(slowMs),
});

export const testsSchema = z
  .strictObject({
    /** For the `test` stage. Each class has its own; 0 here turns it off for them too. */
    slow_file_ms: slowFileMs(SLOW_FILE_MS),
    unit: z
      .strictObject({
        ...classShape(60, 5_000, SLOW_FILE_MS),
        /** Starting a process or opening a socket throws, however indirectly a spec does it: see io-fence.ts. */
        io_fence: z.boolean().default(false),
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
    integration: z.strictObject(classShape(300, 30_000, 40_000)).optional(),
    e2e: z.strictObject(classShape(900, 120_000, 120_000)).optional(),
  })
  .prefault({});

export type TestsConfig = z.output<typeof testsSchema>;
/** The configured classes alone, without what `[tests]` says of the whole suite. */
export type TestClasses = Pick<TestsConfig, TestClass>;
export type ClassConfig = NonNullable<TestsConfig[TestClass]>;

/** The classes done.toml configures, in the order they run. */
export const configuredClasses = (tests: TestClasses): TestClass[] => TEST_CLASSES.filter((c) => tests[c]);

/** `[tests]` as a rule sees it: one that goes over the entries must meet classes only. */
export const classesOnly = (tests: TestClasses): TestClasses =>
  Object.fromEntries(configuredClasses(tests).map((c) => [c, tests[c]]));

const claims = (config: ClassConfig, path: string): boolean =>
  matchesAny(config.files, path) && !matchesAny(config.exclude, path);

/** Which of `specs` each configured class claims. The one answer to "is this file in that class". */
export const byClass = (specs: readonly string[], tests: TestsConfig): Map<TestClass, string[]> =>
  new Map(configuredClasses(tests).map((c) => [c, specs.filter((s) => claims(tests[c] as ClassConfig, s))]));

export const helperGlob = (helper: string): string => helper.replace(/^\.\//, "");

/** The packages any package.json of the project declares, and the names of its own. */
function packageNames(root: string, listed: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const path of listed.filter((p) => basename(p) === "package.json")) {
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(readFileSync(join(root, path), "utf8")) as Record<string, unknown>;
    } catch {
      continue; // A manifest that is broken on purpose (a fixture) declares nothing.
    }
    if (typeof pkg["name"] === "string") names.add(pkg["name"]);
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"])
      for (const name of Object.keys(pkg[field] ?? {})) names.add(name);
  }
  return names;
}

/** `execa/node` → `execa`, `@example/run/cli` → `@example/run`. */
const packageOf = (specifier: string): string =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

/** Helpers that are neither a file nor a package: a typo here would otherwise flag nothing, for good. */
function unknownHelpers(root: string, helpers: readonly string[]): string[] {
  const listed = listFiles(root);
  const stat = (h: string) => statSync(join(root, h), { throwIfNoEntry: false });
  const unmatched = helpers.filter(
    (h) => stat(h)?.isFile() !== true && !listed.some((p) => matchesAny([helperGlob(h)], p)),
  );
  if (unmatched.length === 0) return [];
  const packages = packageNames(root, listed);
  const wrong = (h: string): string | undefined => {
    if (packages.has(packageOf(h))) return undefined;
    // A directory's files match no helper, so the rule would pass everything they start.
    if (stat(h)?.isDirectory()) return `is a directory: write "${h.replace(/\/+$/, "")}/**" for the files below it`;
    if (isBuiltin(h)) return undefined;
    return "is no file of the project (write its path with the extension), no declared dependency and no built-in module";
  };
  return unmatched.flatMap((h) => {
    const why = wrong(h);
    return why === undefined ? [] : [`[tests.unit.rules.no-spawn-in-unit-tests] helpers: "${h}" ${why}`];
  });
}

export interface Assignment {
  /** Each configured class's spec files. */
  specs: ReadonlyMap<TestClass, readonly string[]>;
  /** Specs in no class or in several, classes with no specs, and helpers that name nothing. */
  problems: string[];
}

/** Put every spec file in its class, and say what does not fit. */
export function assignSpecs(root: string, tests: TestsConfig): Assignment {
  const all = discoverSpecs(root);
  const specs = byClass(all, tests);
  const classes = [...specs.keys()];
  const problems: string[] = [];
  for (const path of all) {
    const owners = classes.filter((c) => specs.get(c)?.includes(path));
    if (!runsWhenNamed(path))
      problems.push(`${path} would not run: Bun ignores a spec named with its extension in capitals, so rename it`);
    if (owners.length === 0)
      problems.push(`${path} is in no test class, so nothing runs it: add it to one class's \`files\``);
    if (owners.length > 1)
      problems.push(`${path} is in ${owners.join(" and ")}: narrow \`files\`, or \`exclude\` it from all but one`);
  }
  for (const c of classes)
    if (specs.get(c)?.length === 0)
      problems.push(`[tests.${c}] matches no spec file (${tests[c]?.files.join(", ")}): fix \`files\`, or delete it`);
  const helpers = tests.unit?.rules["no-spawn-in-unit-tests"].helpers ?? [];
  problems.push(...unknownHelpers(root, helpers));
  return { specs, problems };
}
