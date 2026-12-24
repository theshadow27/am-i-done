import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import { tmpDir } from "../tmp.js";
import {
  type Ast,
  chooseParser,
  noTypescriptParser,
  parse,
  ParseError,
  projectHasTypescript,
  type TSESTree,
  walk,
} from "./ast.js";

const ROOT = join(import.meta.dir, "..", "..");
const CORPUS = join(import.meta.dir, "ast-corpus");

/** The tree as plain data: no parent pointers (they are cycles), keys in a fixed order. */
const plain = (ast: Ast) =>
  JSON.parse(
    JSON.stringify(ast.program, (key, value) =>
      key === "parent"
        ? undefined
        : value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
          : value,
    ),
  );

/** The syntax corpus (`*.ts.txt`, `*.tsx.txt`, `*.js.txt`, …) and every TypeScript file in this package. */
const sources = [
  ...[...new Bun.Glob("*.txt").scanSync({ cwd: CORPUS })].map((name) => ({
    file: name.replace(/\.txt$/, ""),
    path: join(CORPUS, name),
  })),
  ...[...new Bun.Glob("{src,bin,templates,scripts}/**/*.ts").scanSync({ cwd: ROOT })].map((name) => ({
    file: name,
    path: join(ROOT, name),
  })),
];

describe("both parsers produce the same tree", () => {
  it.each(sources.map((s) => [relative(ROOT, s.path), s] as const))("%s", async (_, { file, path }) => {
    const code = await Bun.file(path).text();
    const [ts, oxc] = await Promise.all([parse(file, code, "typescript"), parse(file, code, "oxc")]);
    expect(plain(oxc)).toEqual(plain(ts));
  });
});

describe("parse", () => {
  const code = "#!/usr/bin/env bun\n// note\nconst a = /* inline */ f(1);\n";

  it.each(["typescript", "oxc"] as const)(
    "%s: links parents, keeps comments, and opens the raw parser output",
    async (parser) => {
      const ast = await parse("a.ts", code, parser);
      expect(ast.parser).toBe(parser);
      const declaration = ast.program.body[0] as TSESTree.VariableDeclaration;
      expect(declaration.parent).toBe(ast.program);
      expect(declaration.declarations[0]?.parent).toBe(declaration);
      expect(ast.program.comments?.map((c) => [c.type, c.value, c.loc.start.line])).toEqual([
        ["Line", " note", 2],
        ["Block", " inline ", 3],
      ]);
      expect(declaration.loc).toEqual({ start: { line: 3, column: 0 }, end: { line: 3, column: 28 } });
      if (ast.raw.parser === "typescript")
        expect(ast.raw.tsNode(declaration)).toHaveProperty("kind", expect.any(Number));
      else expect(ast.raw.result).toHaveProperty("module");
    },
  );

  it.each(["typescript", "oxc"] as const)("%s: reports a syntax error where it is", async (parser) => {
    const error = await parse("b.ts", "let x = 1;\nconst = ;", parser).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ file: "b.ts", line: 2 });
    expect((error as ParseError).message).toStartWith("b.ts:2:");
  });

  it("parses JSX only in .tsx and .jsx files", async () => {
    await expect(parse("a.ts", "const a = <div/>;", "typescript")).rejects.toThrow(ParseError);
    expect((await parse("a.tsx", "const a = <div/>;", "typescript")).program.body).toHaveLength(1);
  });

  it("parses an empty file", async () => {
    expect((await parse("c.ts", "", "typescript")).program.body).toEqual([]);
    expect((await parse("c.ts", "", "oxc")).program.body).toEqual([]);
  });
});

describe("walk", () => {
  it("visits every node with its parent, depth first", async () => {
    const { program } = await parse("a.ts", "f(a, [b]);", "oxc");
    const seen: string[] = [];
    walk(program, (node, parent) => seen.push(`${node.type}<${parent?.type ?? "-"}`));
    expect(seen).toEqual([
      "Program<-",
      "ExpressionStatement<Program",
      "CallExpression<ExpressionStatement",
      "Identifier<CallExpression",
      "Identifier<CallExpression",
      "ArrayExpression<CallExpression",
      "Identifier<ArrayExpression",
    ]);
  });
});

describe("projectHasTypescript / chooseParser", () => {
  it("prefers typescript when the project declares it, falls back to oxc, and honours a choice", () => {
    expect(projectHasTypescript(ROOT)).toBe(true);
    using dir = tmpDir();
    expect(projectHasTypescript(dir.path)).toBe(false);
    writeFileSync(join(dir.path, "package.json"), JSON.stringify({ dependencies: { zod: "4" } }));
    expect(projectHasTypescript(dir.path)).toBe(false);
    expect([chooseParser("auto", ROOT), chooseParser("auto", dir.path), chooseParser("oxc", ROOT)]).toEqual([
      "typescript",
      "oxc",
      "oxc",
    ]);
  });

  it("takes oxc under TypeScript 7, also where a workspace installs it above the project", () => {
    using dir = tmpDir();
    const root = join(dir.path, "packages", "a");
    mkdirSync(root, { recursive: true });
    mkdirSync(join(dir.path, "node_modules", "typescript"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: { typescript: "*" } }));
    const chosen = ["6.0.3", "7.1.2"].map((version) => {
      writeFileSync(join(dir.path, "node_modules", "typescript", "package.json"), JSON.stringify({ version }));
      return chooseParser("auto", root);
    });
    expect(chosen).toEqual(["typescript", "oxc"]);
  });

  it("says what is missing when the typescript parser does not load", () => {
    const cause = new TypeError("undefined is not an object");
    expect(() => noTypescriptParser(cause)).toThrow(/undefined is not an object.*TypeScript 7 cannot be used/);
  });
});
