import { join } from "node:path";

import { z } from "zod";

import type { Config } from "../config.js";
import { ID, loadModules } from "../modules.js";
import type { PlannedStage } from "../runner.js";
import { today } from "../today.js";
import { PHASES, type Stage, type StageFunction } from "../types.js";
import { warnUntilProblems, warnUntilSchema } from "../waivers.js";
import { order } from "./order.js";

/** Where the built-in stages live. */
export const BUILTIN_DIR = join(import.meta.dir, "builtin");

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
  /** Stages this mode would run that were left out because the project lacks their tools, and why. */
  absent: Array<{ id: string; why: string }>;
}

/**
 * The stages for `mode`: the selected built-ins, then the project's own (a project stage with a
 * built-in's id replaces it), minus `[stages] skip`, minus those another mode owns or whose tools the
 * project lacks, in derived order. A stage `[stages] load` names must have its tools.
 */
export async function planStages(config: Config, mode: string, builtinDir: string = BUILTIN_DIR): Promise<StagePlan> {
  const { load, recommended, skip, dirs } = config.stages;
  const builtinModules = await loadModules([builtinDir], "stage", stageSchema, builtinDir);
  const localModules = await loadModules(dirs, "stage", stageSchema, config.root);
  const modules = new Map(localModules.map((m) => [m.value, m.path]));
  const builtins = builtinModules.map((m) => {
    const modes = config.stages.modes[m.value.id];
    const stage = modes === undefined ? m.value : { ...m.value, modes };
    modules.set(stage, m.path);
    return stage;
  });
  const local = localModules.map((m) => m.value);
  const builtinIds = new Set(builtins.map((s) => s.id));
  const localIds = new Set(local.map((s) => s.id));
  const skipped = new Set(skip.map((s) => s.id));
  const waiver = { today: today(), requireIssue: config.suppression.require_issue };
  const problems = [
    ...load.filter((id) => !builtinIds.has(id)).map((id) => `load "${id}" is not a built-in stage`),
    ...Object.keys(config.stages.modes)
      .filter((id) => !builtinIds.has(id))
      .map((id) => `modes names "${id}", which is not a built-in stage (a project stage sets its own modes)`),
    ...[...skipped].filter((id) => !builtinIds.has(id) && !localIds.has(id)).map((id) => `skip "${id}" is not a stage`),
    ...localModules.flatMap((m) => warnUntilProblems(m.file, m.value.warnUntil, waiver)),
  ];
  if (problems.length > 0) throw new Error(`[stages] in done.toml: ${problems.join("; ")}`);

  const chosen = load.length > 0 ? builtins.filter((b) => load.includes(b.id)) : recommended ? builtins : [];
  const all = [...chosen.filter((b) => !localIds.has(b.id)), ...local];
  const inMode = all.filter((s) => !skipped.has(s.id) && (s.modes === undefined || s.modes.includes(mode)));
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
  const plan = order(stages, new Set([...builtinIds, ...localIds]));
  return { plan: plan.map((p) => ({ ...p, module: modules.get(p.stage) as string })), all, absent };
}
