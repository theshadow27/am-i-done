import { describe, expect, it } from "bun:test";
import { maskComments, maskNonCode, maskNonComments } from "./mask.ts";

/** Mask, then show masked spans as `_` so expectations stay readable. */
const show = (source: string) =>
  maskNonCode(source)
    .split("")
    .map((c, i) => (c === " " && source[i] !== " " ? "_" : c))
    .join("");

describe("maskNonCode", () => {
  it("keeps length and line breaks", () => {
    const source = "a // c\n/* x\ny */ b";
    const masked = maskNonCode(source);
    expect(masked.length).toBe(source.length);
    expect(masked.split("\n").length).toBe(3);
  });

  it.each([
    ["x as any; // as any", "x as any; __ __ ___"],
    ["f(/* as any */ 1)", "f(__ __ ___ __ 1)"],
    ["s = \"as any\" + 'q';", "s = \"__ ___\" + '_';"],
    ['s = "a\\"b";', 's = "____";'],
    ["t = `a ${x as any} b`;", "t = `_ ${x as any} _`;"],
    ["t = `${ {a: 1}.a } z`;", "t = `${ {a: 1}.a } _`;"],
    ["t = `${`in ${n}`} z`", "t = `${`__ ${n}`} _`"],
    ["t = `\\` still`", "t = `__ _____`"],
    ["r = /as any\\//g;", "r = /__ _____/g;"],
    ["r = [/[/]x/];", "r = [/____/];"],
    ["return /\\d+/.test(s)", "return /___/.test(s)"],
    ["a = b / c / d", "a = b / c / d"],
    ["x = y\n/ 2", "x = y\n/ 2"],
    ["/re/i", "/__/i"],
  ])("%s", (source, expected) => expect(show(source)).toBe(expected));

  it("stops an unterminated string, regex or comment at the end of its line or file", () => {
    expect(show('a = "open\nb')).toBe('a = "____\nb');
    expect(show("a = /open\nb")).toBe("a = /____\nb");
    expect(show("x /* open")).toBe("x __ ____");
    expect(show("x // end")).toBe("x __ ___");
    expect(show("t = `open")).toBe("t = `____");
    expect(show("t = `${open")).toBe("t = `${open");
  });
});

describe("maskNonComments", () => {
  it("keeps only comments", () => {
    expect(maskNonComments('a = "// no"; // yes\n/* b */ c')).toBe(`${" ".repeat(13)}// yes\n/* b */  `);
  });
});

describe("maskComments", () => {
  it("blanks comments and keeps code and literals", () => {
    expect(maskComments('a = "// no"; // yes\n/* b */ c')).toBe(`a = "// no"; ${" ".repeat(6)}\n${" ".repeat(7)} c`);
  });
});
