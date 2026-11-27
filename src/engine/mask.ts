/**
 * A copy of JS/TS source with comments and the contents of string, template and regex literals
 * replaced by spaces. Offsets and line breaks are unchanged, so a match in the mask is a match at
 * the same place in the source, and a pattern cannot fire on prose or on data.
 *
 * A lexer, not a parser: it tracks quotes, comments, `${}` nesting inside templates, and whether a
 * `/` can start a regex from the token before it. That last call is a heuristic (as it is for every
 * tool that does not parse), and it errs towards treating `/` as division.
 */
export function maskNonCode(source: string): string {
  return lex(source).code;
}

/** The source with only its comments blanked: code and literals survive. */
export function maskComments(source: string): string {
  const { comments } = lex(source);
  return source
    .split("")
    .map((c, i) => (comments[i] === " " || c === "\n" ? c : " "))
    .join("");
}

/** The inverse view: only comments survive, everything else is spaces. */
export function maskNonComments(source: string): string {
  return lex(source).comments;
}

function lex(source: string): { code: string; comments: string } {
  const lexer = new Lexer(source);
  for (let i = 0; i < source.length; ) i = lexer.step(i);
  return { code: lexer.code.join(""), comments: lexer.comments.join("") };
}

class Lexer {
  readonly code: string[];
  readonly comments: string[];
  /** One entry per open `${`: the count of `{` opened inside it and not yet closed. */
  private readonly templates: number[] = [];
  /** The last non-space code character, which decides whether a `/` can start a regex. */
  private prev = "";

  constructor(private readonly source: string) {
    this.code = source.split("");
    this.comments = source.split("").map((c) => (c === "\n" ? c : " "));
  }

  /** Consume the token at `i`; return where the next one starts. */
  step(i: number): number {
    const c = this.source[i] as string;
    if (c === "/") return this.slash(i);
    if (c === '"' || c === "'") return this.string(i, c);
    if (c === "`") return this.template(i + 1);
    if (c === "{" || c === "}") return this.brace(i, c);
    if (!/\s/.test(c)) this.prev = c;
    return i + 1;
  }

  /** Inside `${…}`, count braces; the `}` that closes the expression resumes the template's text. */
  private brace(i: number, c: string): number {
    const depth = this.templates.length - 1;
    this.prev = c;
    if (depth < 0) return i + 1;
    if (c === "}" && this.templates[depth] === 0) {
      this.templates.pop();
      return this.template(i + 1);
    }
    this.templates[depth] = (this.templates[depth] as number) + (c === "{" ? 1 : -1);
    return i + 1;
  }

  /** A `/` opens a comment, a regex, or is division. */
  private slash(i: number): number {
    const next = this.source[i + 1];
    if (next === "/") return this.comment(i, this.source.indexOf("\n", i), 0);
    if (next === "*") return this.comment(i, this.source.indexOf("*/", i + 2), 2);
    if (regexMayStart(this.source, i, this.prev)) return this.regex(i);
    this.prev = "/";
    return i + 1;
  }

  private blank(from: number, to: number): void {
    for (let k = from; k < to; k++) if (this.code[k] !== "\n") this.code[k] = " ";
  }

  /** A comment from `start` to `end` (+ `closer` chars), or to the end of the source. */
  private comment(start: number, end: number, closer: number): number {
    const stop = end === -1 ? this.source.length : end + closer;
    for (let k = start; k < stop; k++) this.comments[k] = this.source[k] as string;
    this.blank(start, stop);
    return stop;
  }

  private string(start: number, quote: string): number {
    const close = closingQuote(this.source, start, quote);
    this.blank(start + 1, close);
    this.prev = quote;
    return this.source[close] === quote ? close + 1 : close;
  }

  private regex(start: number): number {
    const { close, end } = regexEnd(this.source, start);
    this.blank(start + 1, close);
    this.prev = "/";
    return end;
  }

  /** From inside a template's text: blank to the closing backtick, or stop after a `${`. */
  private template(from: number): number {
    const { source } = this;
    let k = from;
    while (k < source.length && source[k] !== "`" && !(source[k] === "$" && source[k + 1] === "{")) {
      k += source[k] === "\\" ? 2 : 1;
    }
    this.blank(from, Math.min(k, source.length));
    this.prev = "`";
    if (source[k] === "`") return k + 1;
    if (k < source.length) this.templates.push(0);
    return Math.min(k + 2, source.length);
  }
}

/** Index of the quote closing the string at `start`, or of the end of its line if it is unterminated. */
function closingQuote(source: string, start: number, quote: string): number {
  let k = start + 1;
  while (k < source.length && source[k] !== quote && source[k] !== "\n") k += source[k] === "\\" ? 2 : 1;
  return Math.min(k, source.length);
}

const REGEX_AFTER_WORD = /(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|void|yield|await|delete|throw|new)$/;

/** A `/` starts a regex after an operator, an opening bracket, a keyword, or nothing at all. */
function regexMayStart(source: string, at: number, prev: string): boolean {
  if (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev)) return true;
  return /[\w$]/.test(prev) && REGEX_AFTER_WORD.test(source.slice(Math.max(0, at - 12), at).trimEnd());
}

/** The regex starting at `start`: where its closing `/` is (or its line ends), and where its flags end. */
function regexEnd(source: string, start: number): { close: number; end: number } {
  let k = start + 1;
  let inClass = false;
  while (k < source.length && source[k] !== "\n") {
    const c = source[k];
    if (c === "\\") k++;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) break;
    k++;
  }
  const close = k;
  if (source[k] !== "/") return { close, end: k };
  k++;
  while (k < source.length && /[a-z]/i.test(source[k] as string)) k++;
  return { close, end: k };
}
