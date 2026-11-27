import { join } from "node:path";
import { z } from "zod";
import type { Config } from "../config.ts";
import { ID, loadModules } from "../modules.ts";
import type { PlannedStage } from "../runner.ts";
import { PHASES, type Stage, type StageFunction } from "../types.ts";
import { order } from "./order.ts";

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
  enabled: fn<(root: string) => boolean>().optional(),
  cores: z.union([z.number().positive(), z.literal("max")]).optional(),
  reads: strings.optional(),
  writes: strings.optional(),
  timeoutMs: z.number().int().positive().optional(),
  failOnOutput: z.array(z.strictObject({ pattern: z.instanceof(RegExp), why: z.string().min(1) })).optional(),
  onFailure: z.union([z.string().min(1), strings]).optional(),
  warnUntil: z.iso.date().optional(),
}) as z.ZodType<Stage>;

export interface StagePlan {
  plan: PlannedStage[];
  /** Every stage found, before mode, skip and capability filtering. */
  all: Stage[];
}

/**
 * The stages for `mode`: the selected built-ins, then the project's own (a project stage with a
 * built-in's id replaces it), minus `[stages] skip`, minus those another mode owns or whose tools the
 * project lacks, in derived order.
 */
export async function planStages(config: Config, mode: string, builtinDir: string = BUILTIN_DIR): Promise<StagePlan> {
  const { load, recommended, skip, dirs } = config.stages;
  const builtinModules = await loadModules([builtinDir], "stage", stageSchema, builtinDir);
  const localModules = await loadModules(dirs, "stage", stageSchema, config.root);
  const modules = new Map([...builtinModules, ...localModules].map((m) => [m.value, m.path]));
  const builtins = builtinModules.map((m) => m.value);
  const local = localModules.map((m) => m.value);
  const builtinIds = new Set(builtins.map((s) => s.id));
  const localIds = new Set(local.map((s) => s.id));
  const typos = [
    ...load.filter((id) => !builtinIds.has(id)).map((id) => `load "${id}" is not a built-in stage`),
    ...skip.filter((id) => !builtinIds.has(id) && !localIds.has(id)).map((id) => `skip "${id}" is not a stage`),
  ];
  if (typos.length > 0) throw new Error(`[stages] in done.toml: ${typos.join("; ")}`);

  const chosen = load.length > 0 ? builtins.filter((b) => load.includes(b.id)) : recommended ? builtins : [];
  const all = [...chosen.filter((b) => !localIds.has(b.id)), ...local];
  const inMode = all.filter((s) => !skip.includes(s.id) && (s.modes === undefined || s.modes.includes(mode)));
  const capable = await Promise.all(inMode.map(async (s) => (s.enabled ? s.enabled(config.root) : true)));
  const stages = inMode.filter((_, i) => capable[i]);
  if (stages.length === 0) throw new Error(`no stages to run in mode "${mode}"`);
  const plan = order(stages, new Set([...builtinIds, ...localIds]));
  return { plan: plan.map((p) => ({ ...p, module: modules.get(p.stage) as string })), all };
}
