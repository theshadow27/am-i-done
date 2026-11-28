/**
 * A copy of JS/TS source with comments and the contents of string, template and regex literals
 * replaced by spaces. Offsets and line breaks are unchanged, so a match in the mask is a match at
 * the same place in the source, and a pattern cannot fire on prose or on data.
 *
 * A lexer, not a parser: it tracks quotes, comments, `${}` nesting inside templates, and whether a
 * `/` can start a regex from the token before it. That last call is a heuristic (as it is for every
 * tool that does not parse), and it errs towards treating `/` as division.
 *
 * With `jsx`, an element is read where an expression can start: its text and attribute strings are
 * literals, and its `{…}` expressions are code. Plain TypeScript (`.ts`) has no JSX: there `<T>x` is
 * a type assertion.
 */
export interface MaskOptions {
  jsx?: boolean;
}

/** Whether files with extension `ext` (no dot) may hold JSX. */
export const jsxIn = (ext: string): boolean => !["ts", "mts", "cts"].includes(ext);

export function maskNonCode(source: string, options: MaskOptions = {}): string {
  return lex(source, options).code;
}

/** The source with only its comments blanked: code and literals survive. */
export function maskComments(source: string, options: MaskOptions = {}): string {
  const lexed = lex(source, options);
  lexed.withoutComments ??= source
    .split("")
    .map((c, i) => (lexed.comments[i] === " " || c === "\n" ? c : " "))
    .join("");
  return lexed.withoutComments;
}

/** The inverse view: only comments survive, everything else is spaces. */
export function maskNonComments(source: string, options: MaskOptions = {}): string {
  return lex(source, options).comments;
}

interface Lexed {
  code: string;
  comments: string;
  withoutComments?: string;
}

/**
 * Every rule of a run masks the same files, so each file is lexed once per JSX setting: the last
 * few thousand sources are kept. Keyed by the text itself, so an edited file is lexed again.
 */
const LEXED: Record<"jsx" | "plain", Map<string, Lexed>> = { jsx: new Map(), plain: new Map() };
const KEPT = 8192;

function lex(source: string, { jsx = false }: MaskOptions): Lexed {
  const cache = LEXED[jsx ? "jsx" : "plain"];
  const hit = cache.get(source);
  if (hit !== undefined) return hit;
  if (cache.size >= KEPT) cache.clear();
  const lexed = lexOnce(source, jsx);
  cache.set(source, lexed);
  return lexed;
}

function lexOnce(source: string, jsx: boolean): Lexed {
  const lexer = new Lexer(source, jsx);
  for (let i = 0; i < source.length; ) i = lexer.step(i);
  return { code: lexer.code.join(""), comments: lexer.comments.join("") };
}

/**
 * An open `${` or JSX `{`: the `{` opened inside it and not yet closed, and what its closing `}`
 * returns to. `depth` is how many JSX elements are open around it.
 */
type Frame = { braces: number } & ({ resume: "template" } | { resume: "tag" | "children"; depth: number });

class Lexer {
  readonly code: string[];
  readonly comments: string[];
  private readonly frames: Frame[] = [];
  /** The last non-space code character, which decides whether a `/` can start a regex. */
  private prev = "";

  constructor(
    private readonly source: string,
    private readonly jsx: boolean,
  ) {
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
    if (c === "<" && this.jsx && jsxMayStart(this.source, i, this.prev)) return this.tag(i + 1, 0);
    if (!/\s/.test(c)) this.prev = c;
    return i + 1;
  }

  /** Inside `${…}` or a JSX `{…}`, count braces; the `}` that closes it resumes what it interrupted. */
  private brace(i: number, c: string): number {
    const frame = this.frames.at(-1);
    this.prev = c;
    if (frame === undefined) return i + 1;
    if (c === "}" && frame.braces === 0) {
      this.frames.pop();
      if (frame.resume === "template") return this.template(i + 1);
      return frame.resume === "tag" ? this.tag(i + 1, frame.depth) : this.children(i + 1, frame.depth);
    }
    frame.braces += c === "{" ? 1 : -1;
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
    if (k < source.length) this.frames.push({ braces: 0, resume: "template" });
    return Math.min(k + 2, source.length);
  }

  /**
   * Inside a JSX tag (after `<` or `</`), with `depth` elements already open around it: names and
   * attributes are code, attribute strings are literals, and `{` hands over to code until its `}`.
   */
  private tag(from: number, depth: number): number {
    const { source } = this;
    let k = from;
    while (k < source.length) {
      const c = source[k] as string;
      if (c === "{") {
        this.frames.push({ braces: 0, resume: "tag", depth });
        this.prev = "{";
        return k + 1;
      }
      if (c === ">") return this.tagEnd(from, k, depth);
      k = c === '"' || c === "'" ? this.attribute(k, c) : k + 1;
    }
    return k;
  }

  /** An attribute string, which may span lines; returns the index past its closing quote. */
  private attribute(start: number, quote: string): number {
    const close = this.source.indexOf(quote, start + 1);
    const end = close === -1 ? this.source.length : close;
    this.blank(start + 1, end);
    return end + 1;
  }

  /**
   * The `>` at `at` ends the tag begun at `from`: an opening tag opens an element, a closing one
   * closes one, and `/>` neither. With none left open the expression is over and code resumes.
   */
  private tagEnd(from: number, at: number, depth: number): number {
    const { source } = this;
    const closing = source[from - 1] === "/" && source[from - 2] === "<";
    const open = closing ? depth - 1 : source[at - 1] === "/" ? depth : depth + 1;
    if (open > 0) return this.children(at + 1, open);
    this.prev = ")";
    return at + 1;
  }

  /** An element's children: text is a literal; `{` is code; `<` opens a child or closes this element. */
  private children(from: number, depth: number): number {
    const { source } = this;
    let k = from;
    while (k < source.length && source[k] !== "<" && source[k] !== "{") k++;
    this.blank(from, k);
    if (k >= source.length) return k;
    if (source[k] === "{") {
      this.frames.push({ braces: 0, resume: "children", depth });
      this.prev = "{";
      return k + 1;
    }
    return source[k + 1] === "/" ? this.tag(k + 2, depth) : this.tag(k + 1, depth);
  }
}

/** Index of the quote closing the string at `start`, or of the end of its line if it is unterminated. */
function closingQuote(source: string, start: number, quote: string): number {
  let k = start + 1;
  while (k < source.length && source[k] !== quote && source[k] !== "\n") k += source[k] === "\\" ? 2 : 1;
  return Math.min(k, source.length);
}

const REGEX_AFTER_WORD = /(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|void|yield|await|delete|throw|new)$/;
const EXPRESSION_AFTER_WORD = /(?:^|[^\w$])(?:return|case|do|else|in|of|yield|await|default)$/;

/**
 * A `<` starts a JSX element where an expression can start (after an operator, an opening bracket,
 * `=>`, or a keyword such as `return`), when a name or `>` follows. `<T,>` and `<T extends U>` are
 * type parameters.
 */
function jsxMayStart(source: string, at: number, prev: string): boolean {
  const next = source.slice(at + 1, at + 64);
  if (!/^(?:>|[A-Za-z_$])/.test(next) || /^[\w$.]+\s*(?:,|extends\b)/.test(next)) return false;
  if (prev === ">") return source.slice(0, at).trimEnd().endsWith("=>");
  if (prev === "" || "(,=:[!&|?{};".includes(prev)) return true;
  return /[\w$]/.test(prev) && EXPRESSION_AFTER_WORD.test(source.slice(Math.max(0, at - 12), at).trimEnd());
}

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
