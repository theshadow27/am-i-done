import { describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";

import { parseJunit } from "./junit.js";
import { tmpDir } from "./tmp.js";

const SPEC = `
import { beforeAll, describe, expect, it } from "bun:test";
describe('a <"&\\'> b', () => {
  describe("in\\nner", () => {
    it("passes", () => {});
    it("fails", () => expect(1).toBe(2));
  });
});
describe("a", () => { it("b > c", () => {}); });
describe("a > b", () => { it("c", () => {}); });
it("throws nothing much", () => { throw new Error(); });
it.skip("skipped", () => {});
it.todo("todo");
it("import()", async () => { await import("./gone.js"); });
it("require", () => { require("./gone.js"); });
it("export", async () => { const user = "./user.ts"; await import(user); });
it("bad syntax", async () => { const bad = "./bad.ts"; await import(bad); });
it("(unhandled error)", () => { throw new Error("a case may be called this"); });
describe("hook", () => {
  beforeAll(() => { throw new Error("hook"); });
  it("unreached", () => {});
});
`;

describe("parseJunit", () => {
  it("reads what the running Bun reports: names, nesting, and every way a case can end", () => {
    using dir = tmpDir("junit-");
    const write = (name: string, text: string) => writeFileSync(dir.join(name), text);
    write("a.spec.ts", SPEC);
    write("lib.ts", "export const here = 1;\n");
    write("user.ts", 'import { gone } from "./lib.ts";\nconsole.log(gone);\n');
    write("bad.ts", "let x = ;\n");
    write("b.spec.ts", 'import "./gone.js";\n');
    const argv = ["test", "--reporter=junit", "--reporter-outfile=out.xml", "./a.spec.ts", "./b.spec.ts"];
    Bun.spawnSync([process.execPath, ...argv], { cwd: dir.path, stdout: "ignore", stderr: "ignore" });
    const files = parseJunit(readFileSync(dir.join("out.xml"), "utf8"));
    const cases = files.get("a.spec.ts")?.cases ?? [];
    expect(cases.map((c) => [...c.path, c.status])).toEqual([
      ["a <\"&'> b", "in\nner", "passes", "passed"],
      ["a <\"&'> b", "in\nner", "fails", "failed"],
      ["a", "b > c", "passed"],
      ["a > b", "c", "passed"],
      ["throws nothing much", "failed"],
      ["skipped", "skipped"],
      ["todo", "skipped"],
      ["import()", "unresolved"],
      ["require", "unresolved"],
      ["export", "unresolved"],
      ["bad syntax", "unresolved"],
      ["(unhandled error)", "failed"],
    ]);
    expect(cases[0]?.line).toBe(5);
    expect(cases[1]?.message).toStartWith("expect(received).toBe(expected)");
    expect(files.get("a.spec.ts")?.loadError).toBeUndefined();
    // Bun 1.4 leaves the file out instead.
    expect(files.get("b.spec.ts")?.loadError ?? "Cannot find module").toStartWith("Cannot find module");
    expect(files.get("b.spec.ts")?.cases ?? []).toEqual([]);
  });

  it("knows a file that did not load, with or without a message, and decodes every form of character reference", () => {
    const suite = (failure: string) =>
      `<testsuites><testsuite name="x" file="x"><testcase name="(unhandled error)">${failure}</testcase></testsuite></testsuites>`;
    expect(parseJunit(suite('<failure type="Error" message="&bogus; &amp; &#65;&#x42;&#X1f600;" />')).get("x")).toEqual(
      {
        cases: [],
        loadError: "&bogus; & AB😀",
      },
    );
    expect(parseJunit(suite('<failure type="Error" />')).get("x")?.loadError).toBe("an error outside any test");
  });
});
