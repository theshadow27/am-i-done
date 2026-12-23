import { describe, expect, it } from "bun:test";

import type { Stage } from "../types.js";
import { order } from "./order.js";

const s = (id: string, over: Partial<Stage> = {}): Stage => ({ id, description: id, command: "true", ...over });
const ids = (stages: Stage[], known: string[] = []) =>
  order(stages, new Set([...stages.map((x) => x.id), ...known])).map((p) => [p.stage.id, p.deps]);

describe("order", () => {
  it("orders by phase, then by id, with every earlier phase as a dependency", () => {
    const stages = [
      s("zeta"),
      s("report", { phase: "report" }),
      s("alpha"),
      s("install", { phase: "setup" }),
      s("t", { phase: "test" }),
    ];
    expect(ids(stages)).toEqual([
      ["install", []],
      ["alpha", [0]],
      ["zeta", [0]],
      ["t", [0, 1, 2]],
      ["report", [0, 1, 2, 3]],
    ]);
  });

  it("lets stages stand in for an id, and one of them wait for the rest by that id", () => {
    const stages = [s("a", { after: ["all"] }), s("b"), s("c"), s("d", { before: ["all"] })];
    const plan = order(stages, new Set(["a", "b", "c", "d"]), new Map([["all", ["a", "b", "c"]]]));
    expect(plan.map((p) => [p.stage.id, p.deps])).toEqual([
      ["d", []],
      ["b", [0]],
      ["c", [0]],
      ["a", [0, 1, 2]],
    ]);
  });

  it("honours after and before within a phase", () => {
    const stages = [s("a", { after: ["c"] }), s("b"), s("c", { before: ["b"] })];
    expect(ids(stages)).toEqual([
      ["c", []],
      ["a", [0]],
      ["b", [0]],
    ]);
  });

  it("accepts an edge that agrees with the phase order", () => {
    expect(ids([s("lint", { after: ["install"] }), s("install", { phase: "setup" })])).toEqual([
      ["install", []],
      ["lint", [0]],
    ]);
  });

  it("ignores an edge to a known stage that is not in this run", () => {
    expect(ids([s("a", { after: ["lint"], before: ["test"] })], ["lint", "test"])).toEqual([["a", []]]);
  });

  it("rejects typos, self-edges, cycles and edges against the phase order", () => {
    expect(() => ids([s("a", { after: ["nope"] })])).toThrow('stage "a" names unknown stage "nope"');
    expect(() => ids([s("a", { before: ["a"] })])).toThrow("names itself");
    expect(() => ids([s("a", { after: ["b"] }), s("b", { after: ["a"] }), s("c")])).toThrow("cycle through: a, b");
    expect(() => ids([s("a", { before: ["i"] }), s("i", { phase: "setup" })])).toThrow(
      '"a" (check) cannot run before "i" (setup)',
    );
  });
});
