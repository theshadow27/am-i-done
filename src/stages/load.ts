import { join } from "node:path";

import { z } from "zod";

import type { Config } from "../config.js";
import { ID, loadModules } from "../modules.js";
import type { PlannedStage } from "../runner.js";
import { type ClassConfig, configuredClasses, TEST_CLASSES, type TestClass } from "../test-classes.js";
import { today } from "../today.js";
import { PHASES, type Stage, type StageFunction } from "../types.js";
import { warnUntilProblems, warnUntilSchema } from "../waivers.js";
import { order } from "./order.js";

/** Where the built-in stages live. */
export const BUILTIN_DIR = join(import.meta.dir, "builtin");
/** Where the test class stages live: loaded only for the classes done.toml configures. */
export const CLASS_DIR = join(import.meta.dir, "classes");

const fn = <T>() => z.custom<T>((v) => typeof v === "function", "expected a function");
const strings = z.array(z.string().min(1));
const filter = z.union([z.boolean(), fn<(o: never) => never>()]);

const stageSchema: z.ZodType<Stage> = z.strictObject({
  id: z.string().regex(ID, "kebab-case: lowercase letters, digits and single dashes"),
  description: z.string().min(1),
  command: z.union([z.string().min(1), strings.min(1), fn<StageFunction>()]),
  phase: z.enum(PHASES).optional(),
  modes: strings.min(1).optional(),
  after: strings.optional(),
  before: strings.optional(),
  args: strings.optional(),
  env: z.record(z.string(), z.string()).optional(),
  ci: filter.optional(),
  ai: filter.optional(),
  sh: filter.optional(),
  enabled: fn<(root: string) => true | string>().optional(),
  cores: z.union([z.number().positive(), z.literal("max")]).optional(),
  reads: strings.optional(),
  writes: strings.optional(),
  timeoutMs: z.number().int().positive().optional(),
  failOnOutput: z.array(z.strictObject({ pattern: z.instanceof(RegExp), why: z.string().min(1) })).optional(),
  onFailure: z.union([z.string().min(1), strings]).optional(),
  warnUntil: warnUntilSchema.optional(),
}) as z.ZodType<Stage>;

export interface StagePlan {
  plan: PlannedStage[];
  /** Every stage found, before mode, skip and capability filtering. */
  all: Stage[];
  /** Stages left out because the project lacks their tools, and test classes this run does not cover, and why. */
  absent: Array<{ id: string; why: string }>;
}

/**
 * The stages for `mode`: the selected built-ins, then the project's own (a project stage with a
 * built-in's id replaces it), minus `[stages] skip`, minus those another mode owns or whose tools the
 * project lacks, in derived order. A stage `[stages] load` names must have its tools.
 *
 * With test classes configured, a stage per class replaces the built-in `test`, whatever `load` and
 * `recommended` say: only a `skip` with a reason, or the mode, leaves a class out, and `absent` then
 * names it. `requested` is a class asked for by name, which runs in any mode.
 */
export async function planStages(
  config: Config,
  mode: string,
  builtinDir: string = BUILTIN_DIR,
  requested?: string,
): Promise<StagePlan> {
  const { load, recommended, skip, dirs } = config.stages;
  const classes = new Set<string>(configuredClasses(config.tests));
  const builtinModules = await builtinStages(builtinDir, classes);
  const localModules = await loadModules(dirs, "stage", stageSchema, config.root);
  const modules = new Map(localModules.map((m) => [m.value, m.path]));
  const builtins = builtinModules.map((m) => {
    const modes = config.stages.modes[m.value.id];
    const own = modes === undefined ? m.value : { ...m.value, modes };
    const stage = classes.has(own.id)
      ? withTimeout(own, config.tests[own.id as TestClass] as ClassConfig)
      : afterClasses(own, classes);
    modules.set(stage, m.path);
    return stage;
  });
  const local = localModules.map((m) => m.value);
  const builtinIds = new Set(builtins.map((s) => s.id));
  const localIds = new Set(local.map((s) => s.id));
  const skipped = new Set(skip.map((s) => s.id));
  const gone = (id: string) =>
    id === "test" && classes.size > 0 ? ` ([tests] replaces it with ${[...classes].join(", ")})` : "";
  const waiver = { today: today(), requireIssue: config.suppression.require_issue };
  const problems = [
    ...load.filter((id) => !builtinIds.has(id)).map((id) => `load "${id}" is not a built-in stage${gone(id)}`),
    ...Object.keys(config.stages.modes)
      .filter((id) => !builtinIds.has(id))
      .map(
        (id) =>
          `modes names "${id}", which is not a built-in stage${gone(id) || " (a project stage sets its own modes)"}`,
      ),
    ...[...skipped]
      .filter((id) => !builtinIds.has(id) && !localIds.has(id))
      .map((id) => `skip "${id}" is not a stage${gone(id)}`),
    ...localModules.flatMap((m) => warnUntilProblems(m.file, m.value.warnUntil, waiver)),
  ];
  if (problems.length > 0) throw new Error(`[stages] in done.toml: ${problems.join("; ")}`);

  const chosen = builtins.filter((b) => classes.has(b.id) || (load.length > 0 ? load.includes(b.id) : recommended));
  const all = [...chosen.filter((b) => !localIds.has(b.id)), ...local];
  const isClass = (s: Stage) => classes.has(s.id) && !localIds.has(s.id);
  const inMode = all.filter(
    (s) =>
      !skipped.has(s.id) && (s.modes === undefined || s.modes.includes(mode) || (isClass(s) && s.id === requested)),
  );
  const classesOut = TEST_CLASSES.flatMap((id) =>
    all.filter((s) => s.id === id && isClass(s) && !inMode.includes(s)),
  ).map((s) => ({ id: s.id, why: classOut(s, skip) }));
  const probes = await Promise.all(inMode.map(async (s) => (s.enabled ? s.enabled(config.root) : true)));
  const absent = inMode.flatMap((s, i) => {
    const probe: unknown = probes[i];
    return probe === true ? [] : [{ id: s.id, why: typeof probe === "string" ? probe : "its probe said no" }];
  });
  const required = absent.filter((a) => load.includes(a.id));
  if (required.length > 0)
    throw new Error(
      `[stages] load names stages this project cannot run: ${required.map((a) => `${a.id} (${a.why})`).join("; ")}`,
    );
  const stages = inMode.filter((_, i) => probes[i] === true);
  if (stages.length === 0) throw new Error(`no stages to run in mode "${mode}"`);
  // Every class is a known id: `after` may name one this project does not configure.
  const known = new Set([...builtinIds, ...localIds, ...(classes.size > 0 ? TEST_CLASSES : [])]);
  // The classes took the place of `test`, so a stage that waits for it waits for each of them.
  const replaced = classes.size > 0 && !localIds.has("test");
  const plan = order(stages, known, new Map(replaced ? [["test", [...classes]]] : []));
  return {
    plan: plan.map((p) => ({ ...p, module: modules.get(p.stage) as string })),
    all,
    absent: [...absent, ...classesOut],
  };
}

/** The built-in stages, with the test classes' in place of `test` when any is configured. */
async function builtinStages(builtinDir: string, classes: ReadonlySet<string>) {
  const builtins = await loadModules([builtinDir], "stage", stageSchema, builtinDir);
  if (classes.size === 0) return builtins;
  const perClass = await loadModules([CLASS_DIR], "stage", stageSchema, CLASS_DIR);
  return [...builtins.filter((m) => m.value.id !== "test"), ...perClass.filter((m) => classes.has(m.value.id))];
}

/** A built-in that waits for `test` waits for the classes too, also where a project stage has that name. */
const afterClasses = (stage: Stage, classes: ReadonlySet<string>): Stage =>
  stage.after?.includes("test") ? { ...stage, after: [...stage.after, ...classes] } : stage;

/** `stage` under its class's limit; 0 is no limit, as everywhere in done.toml. */
const withTimeout = (stage: Stage, { timeout_seconds }: ClassConfig): Stage => ({
  ...stage,
  timeoutMs: timeout_seconds * 1000,
});

/** Why a configured test class is not in this run. */
function classOut(stage: Stage, skip: Config["stages"]["skip"]): string {
  const skipped = skip.find((s) => s.id === stage.id);
  if (skipped !== undefined) return `[stages] skip: ${skipped.reason}`;
  return `runs in mode ${stage.modes?.join(", ")}, or with --only ${stage.id}`;
}
