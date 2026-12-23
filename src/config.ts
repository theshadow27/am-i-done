import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { z } from "zod";

import { testsSchema } from "./test-classes.js";
import { citesIssue } from "./waivers.js";

export const CONFIG_FILE = "done.toml";

const seconds = z.number().int().nonnegative();
const ids = z.array(z.string().min(1));
/** A stage or rule left out, and why: `{ id = "lint", reason = "… (#12)" }`. */
const skips = z.array(z.strictObject({ id: z.string().min(1), reason: z.string().min(1) }));

/** `[rules] include` by default: every file Bun runs as a script. The built-in rules' fixtures assume it. */
export const DEFAULT_INCLUDE = ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"] as const;

const DEFAULT_CATEGORIES = {
  architecture: "where code lives and what it may import",
  conventions: "house style and banned escape hatches",
  testing: "how specs are written and what they may touch",
  config: "files that are not source: manifests, CI, Dockerfiles",
};

const schema = z.strictObject({
  run: z
    .strictObject({
      /** The whole run's wall-clock limit. 0 disables it. */
      deadline_seconds: seconds.default(1200),
      /** Each stage's default wall-clock limit. 0 disables it. */
      timeout_seconds: seconds.default(300),
      /** Core budget for running stages side by side. 0 means every available core. */
      cores: z.number().int().nonnegative().default(0),
      /**
       * What happens when a stage fails. `diagnose`: run it again once, report whether the failure
       * repeats, and fail either way. `off`: fail at once. `pass`: a failure that does not repeat
       * passes with a warning.
       */
      rerun: z.enum(["diagnose", "off", "pass"]).default("diagnose"),
      out_dir: z.string().min(1).default(".am-i-done"),
      /**
       * Variables removed from every child's environment; a trailing `*` matches a prefix. `NODE_ENV`
       * because Bun loads `.env` into this process and a `development` there would reach `bun test`,
       * which sets `test` only when it is unset. `GIT_*` because a git hook sets `GIT_DIR` and
       * `GIT_INDEX_FILE`, and a spec that runs git would then act on the hook's repository.
       */
      strip_env: z.array(z.string().min(1)).default(["NODE_ENV", "GIT_*"]),
    })
    .prefault({}),
  stages: z
    .strictObject({
      /** Load every built-in stage whose tools the project has. */
      recommended: z.boolean().default(true),
      /** Built-in stages to load. Non-empty: exactly these, whatever `recommended` says. */
      load: ids.default([]),
      /** Stages to leave out, built-in or local, each with its reason. */
      skip: skips.default([]),
      dirs: z.array(z.string().min(1)).default(["scripts/stages"]),
      /** The modes a built-in stage runs in, by id, in place of its own (`{ lint = ["default", "ci"] }`). */
      modes: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)).default({}),
      /** The opt-in `fail-first` stage: a test a change adds must fail on `base`. */
      "fail-first": z
        .strictObject({
          enabled: z.boolean().default(false),
          /** The ref the change will land on. git must not take it for an option. */
          base: z
            .string()
            .regex(/^[^-\s]\S*$/, "expected a git ref, such as origin/main")
            .default("origin/main"),
          /** `report`: a test that passes there is a warning. `fail`: it fails the stage. */
          mode: z.enum(["report", "fail"]).default("report"),
        })
        .prefault({}),
    })
    .prefault({}),
  rules: z
    .strictObject({
      recommended: z.boolean().default(true),
      skip: skips.default([]),
      dirs: z.array(z.string().min(1)).default(["scripts/rules"]),
      /** Files every rule sees unless it names its own `files`. */
      include: z.array(z.string().min(1)).default([...DEFAULT_INCLUDE]),
      /** Excluded in addition to everything git ignores. */
      exclude: z.array(z.string().min(1)).default([]),
      categories: z.record(z.string().min(1), z.string()).default(DEFAULT_CATEGORIES),
      /** The parser behind `ctx.ast()`. `auto`: the project's own typescript, else oxc. */
      parser: z.enum(["auto", "typescript", "oxc"]).default("auto"),
      /**
       * A rule whose wall time exceeds this is named in the output even when it passes. 0 turns the
       * warning off. High enough that a normal CI run stays quiet.
       */
      slowRuleMs: z.number().int().nonnegative().default(5000),
    })
    .prefault({}),
  /** Unit, integration and e2e classes. None configured: `test` runs the whole suite. */
  tests: testsSchema,
  suppression: z
    .strictObject({
      /** Every waiver (a suppression comment, a skip entry, a `warnUntil`) must cite an issue (`#123` or a URL). */
      require_issue: z.boolean().default(true),
      /**
       * Waivers for files that cannot carry a suppression comment (generated files, JSON, a
       * published package whose comments are checked). Each waives `rule` in `file` on the lines
       * whose text contains `match`, and fails the run once it waives nothing.
       */
      waive: z
        .array(
          z.strictObject({
            rule: z.string().min(1),
            file: z.string().min(1),
            /** Text on the violating line. Absent: the whole file, for one that is never edited. */
            match: z.string().min(1).optional(),
            reason: z.string().min(1),
          }),
        )
        .default([]),
    })
    .prefault({}),
  /** What `am-i-done review-status` requires of a pull request, besides a passing review of its head. */
  review: z
    .strictObject({
      /** Checks that must have succeeded, by the name GitHub shows (a matrix job has one per entry). */
      checks: ids.default([]),
      /** Bot reviewers, by login without `[bot]`: each must have reviewed, and reviewed the head once changes were requested. */
      bots: ids.default([]),
    })
    .prefault({}),
  cache: z
    .strictObject({
      /** Skip a local run whose state matches a recent pass. Never applies in CI. */
      skip: z.boolean().default(true),
      max_age_minutes: z.number().int().positive().default(60),
      /** Run only the specs whose imports changed since they last passed (see spec-cache.ts). Never in CI. */
      specs: z.boolean().default(false),
    })
    .prefault({}),
});

export type Config = z.output<typeof schema> & { root: string };

/**
 * The nearest directory at or above `from` that holds `done.toml`, else `undefined`. The search
 * stops at the repository's root (a directory with `.git`), so a project never adopts the
 * configuration of whatever happens to contain it.
 */
export function findRoot(from: string): string | undefined {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (existsSync(join(dir, CONFIG_FILE))) return dir;
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return undefined;
  }
}

/** Parse and validate `done.toml` text. Throws with every problem named. */
export function parseConfig(text: string, root: string): Config {
  let raw: unknown;
  try {
    raw = Bun.TOML.parse(text);
  } catch (error) {
    throw new Error(`${CONFIG_FILE} is not valid TOML: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  const parsed = schema.safeParse(raw);
  const problems = parsed.success
    ? uncited(parsed.data)
    : parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`);
  if (!parsed.success || problems.length > 0) throw new Error(`${CONFIG_FILE} is invalid:\n${problems.join("\n")}`);
  return { ...parsed.data, root };
}

/** Skip entries whose reason cites no issue, when issues are required. */
function uncited(config: z.output<typeof schema>): string[] {
  if (!config.suppression.require_issue) return [];
  const skips = (["stages", "rules"] as const).flatMap((table) =>
    config[table].skip
      .filter((s) => !citesIssue(s.reason))
      .map((s) => `  ${table}.skip "${s.id}": the reason must cite an issue (#123 or a URL)`),
  );
  const waivers = config.suppression.waive
    .filter((w) => !citesIssue(w.reason))
    .map((w) => `  suppression.waive "${w.rule}" in ${w.file}: the reason must cite an issue (#123 or a URL)`);
  return [...skips, ...waivers];
}

/** Load the config governing `cwd`. A project with no `done.toml` gets the defaults, rooted at `cwd`. */
export async function loadConfig(cwd: string): Promise<Config> {
  const root = findRoot(cwd);
  if (root === undefined) return parseConfig("", resolve(cwd));
  return parseConfig(await Bun.file(join(root, CONFIG_FILE)).text(), root);
}
