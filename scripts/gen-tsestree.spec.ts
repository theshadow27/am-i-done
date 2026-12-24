import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { TSESTree as Upstream } from "@typescript-eslint/types";

import { parse, type TSESTree as Ours } from "../src/engine/ast.js";
import { generate, OUTPUT, readUpstream } from "./gen-tsestree.js";

/** `any` would be assignable to everything, so it is asked for by itself. */
type IsAny<T> = 0 extends 1 & T ? true : false;

interface Trees {
  node: Upstream.Node;
  program: Upstream.Program;
}

const upstream = readUpstream();

describe("the TSESTree types", () => {
  it("are what the pinned upstream version generates", () => {
    // A boolean: the difference of two files of 2,500 lines says less than the command does.
    const same = readFileSync(OUTPUT, "utf8") === generate(upstream);
    expect(same, "src/engine/tsestree.d.ts is not what upstream's types generate: run `bun run gen-tsestree`").toBe(
      true,
    );
  });

  // `bun check` is what fails here, for a mistake of the generator that the comparison above repeats.
  it("are assignable to upstream's, and upstream's to them", async () => {
    const toUpstream = (tree: { node: Ours.Node; program: Ours.Program }): Trees => tree;
    const toOurs = (tree: Trees): { node: Ours.Node; program: Ours.Program } => tree;
    const isAny: [IsAny<Ours.Node>, IsAny<Ours.Program>] = [false, false];
    const { program } = await parse("a.ts", "a;", "oxc");
    const tree = { node: program, program };
    expect(toOurs(toUpstream(tree))).toBe(tree);
    expect(isAny).toEqual([false, false]);
  });

  it("are of the version of the parser that makes the trees", () => {
    const { dependencies } = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"));
    expect(dependencies["@typescript-eslint/typescript-estree"]).toBe(upstream.version);
  });

  it("are not generated from a statement the generator does not know", () => {
    const spec = `${upstream.spec}\nexport declare const added: string;`;
    expect(() => generate({ ...upstream, spec })).toThrow("statement in ast-spec.d.ts: export declare const added");
    const parents = `${upstream.parents}\nexport type Added = string;`;
    expect(() => generate({ ...upstream, parents })).toThrow("statement in ts-estree.d.ts: export type Added");
  });

  it("are not generated with a declaration missing", () => {
    const without = (name: string) => upstream.spec.replace(`export declare interface ${name} `, "interface Renamed ");
    expect(() => generate({ ...upstream, spec: without("Decorator") })).toThrow("used but not declared: Decorator");
    expect(() => generate({ ...upstream, spec: without("SwitchCase") })).toThrow(
      "for SwitchCase, which is not declared",
    );
  });
});
