import { describe, expect, it } from "bun:test";

import { jsxIn, maskComments, maskNonCode, maskNonComments } from "./mask.js";

/** Mask, then show masked spans as `_` so expectations stay readable. */
const show = (source: string, jsx = false) =>
  maskNonCode(source, { jsx })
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

describe("maskNonCode with jsx", () => {
  it.each([
    ["x = <b>hi</b> && (y as any);", "x = <b>__</b> && (y as any);"],
    ["x = <p>Don't {y as any}</p>;", "x = <p>_____ {y as any}</p>;"],
    ['x = <a href="it\'s" b={c / d} />;', 'x = <a href="____" b={c / d} />;'],
    ["f(() => <><i>a</i>{`t ${u}`}</>)", "f(() => <><i>_</i>{`_ ${u}`}</>)"],
    [
      "return <ul>{xs.map((x) => <li key={x}>{x}</li>)}</ul> / 2",
      "return <ul>{xs.map((x) => <li key={x}>{x}</li>)}</ul> / 2",
    ],
    ["<div>{/* c */}</div>", "<div>{__ _ __}</div>"],
    ["a = b < c ? d : e", "a = b < c ? d : e"],
    ["const f = <T,>(x: T) => x;", "const f = <T,>(x: T) => x;"],
    ["const g = <T extends U>(x: T) => x;", "const g = <T extends U>(x: T) => x;"],
    ["x = <a\n  t='m\nn'>", "x = <a\n  t='_\n_'>"],
    ["x = <p>open", "x = <p>____"],
    ["x = <p", "x = <p"],
  ])("%s", (source, expected) => expect(show(source, true)).toBe(expected));

  it("leaves `<` alone where jsx is off", () => {
    expect(show("x = <T>y; // c")).toBe("x = <T>y; __ _");
    expect([jsxIn("ts"), jsxIn("mts"), jsxIn("tsx"), jsxIn("js"), jsxIn("jsx")]).toEqual([
      false,
      false,
      true,
      true,
      true,
    ]);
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
