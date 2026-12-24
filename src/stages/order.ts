import type { PlannedStage } from "../runner.js";
import { type Phase, PHASES, type Stage } from "../types.js";

const rank = (stage: Stage): number => PHASES.indexOf(stage.phase ?? "check");
const phaseOf = (stage: Stage): Phase => stage.phase ?? "check";

/**
 * The run order and each stage's dependencies, derived rather than listed.
 *
 * Phases are barriers: a stage depends on every stage of the phases before its own. Within a phase,
 * `after`/`before` add edges, and ties break by id, so the order is the same on every machine. An
 * edge to a stage that exists but is not in this run (another mode, skipped, disabled) is ignored;
 * an edge to an id nothing defines is a typo and throws, as do cycles and edges that point against
 * the phase order. `standIns` are the stages an id means when others have
 * taken its place, in the order they run.
 */
export function order(
  stages: readonly Stage[],
  known: ReadonlySet<string>,
  standIns: ReadonlyMap<string, readonly string[]> = new Map(),
): PlannedStage[] {
  const preds = edges(stages, known, standIns);
  const sorted = topological(stages, preds);
  const index = new Map(sorted.map((s, i) => [s.id, i]));
  return sorted.map((stage) => {
    const deps = new Set([...(preds.get(stage.id) ?? [])].map((id) => index.get(id) as number));
    for (const [i, other] of sorted.entries()) if (rank(other) < rank(stage)) deps.add(i);
    return { stage, deps: [...deps].sort((a, b) => a - b) };
  });
}

/** Each stage's `after`/`before` predecessors among `stages`, validated. */
function edges(
  stages: readonly Stage[],
  known: ReadonlySet<string>,
  standIns: ReadonlyMap<string, readonly string[]>,
): Map<string, Set<string>> {
  const byId = new Map(stages.map((s) => [s.id, s]));
  const preds = new Map<string, Set<string>>(stages.map((s) => [s.id, new Set()]));
  const resolve = (owner: Stage, id: string): Stage | undefined => {
    if (id === owner.id) throw new Error(`stage "${owner.id}" names itself in after/before`);
    const target = byId.get(id);
    if (target === undefined && !known.has(id)) throw new Error(`stage "${owner.id}" names unknown stage "${id}"`);
    return target;
  };
  // A stand-in may itself name the id it stands in for. Its place among the others then says which
  // it means: all of them would close a circle with the one that waits for it.
  const meant = (owner: Stage, side: "after" | "before") =>
    (owner[side] ?? []).flatMap((id) => {
      const others = standIns.get(id) ?? [id];
      const place = others.indexOf(owner.id);
      if (place === -1 || id === owner.id) return others;
      return side === "after" ? others.slice(0, place) : others.slice(place + 1);
    });
  const edge = (from: Stage | undefined, to: Stage | undefined) => {
    if (from === undefined || to === undefined) return;
    if (rank(from) > rank(to)) {
      throw new Error(
        `"${from.id}" (${phaseOf(from)}) cannot run before "${to.id}" (${phaseOf(to)}): phases run in order`,
      );
    }
    preds.get(to.id)?.add(from.id);
  };
  for (const stage of stages) {
    for (const id of meant(stage, "after")) edge(resolve(stage, id), stage);
    for (const id of meant(stage, "before")) edge(stage, resolve(stage, id));
  }
  return preds;
}

/** Kahn's sort, taking the lowest (phase, id) ready stage each time. */
function topological(stages: readonly Stage[], preds: ReadonlyMap<string, ReadonlySet<string>>): Stage[] {
  const sorted: Stage[] = [];
  const pending = new Map(stages.map((s) => [s.id, s]));
  const byRank = (a: Stage, b: Stage) => rank(a) - rank(b) || a.id.localeCompare(b.id);
  while (pending.size > 0) {
    const next = [...pending.values()]
      .filter((s) => [...(preds.get(s.id) ?? [])].every((p) => !pending.has(p)))
      .sort(byRank)[0];
    if (next === undefined)
      throw new Error(`stage order has a cycle through: ${[...pending.keys()].sort().join(", ")}`);
    sorted.push(next);
    pending.delete(next.id);
  }
  return sorted;
}
