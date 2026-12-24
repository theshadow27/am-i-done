import type { TestClass, TestClasses } from "../test-classes.js";
import type { WarnUntil } from "../waivers.js";
/**
 * The rule DSL.
 *
 * A `check` rule returns a {@link Verdict} that only the engine can mint, through `ctx.checked()`
 * or `ctx.skipped()`. The brand is a `unique symbol` no rule file can name, so a bare `return` is a
 * type error and every path through a check has to say whether it inspected the file. Those
 * answers feed the liveness floor: a rule that inspects nothing on the real tree (its marker was
 * renamed, its path gate matches nothing) fails the run instead of passing as if the tree were
 * clean.
 */
import type { Ast } from "./ast.js";
import type { ImportGraph } from "./graph.js";

declare const VERDICT: unique symbol;
export type Verdict = { readonly [VERDICT]: "checked" | "skipped" };

const CHECKED = { kind: "checked" } as unknown as Verdict;
const SKIPPED = { kind: "skipped" } as unknown as Verdict;
export const mintChecked = (): Verdict => CHECKED;
export const mintSkipped = (): Verdict => SKIPPED;
export const isChecked = (verdict: Verdict): boolean => verdict === CHECKED;

export interface FileMeta {
  /** Absolute. */
  path: string;
  /** Relative to the project root, with `/` separators. */
  relativePath: string;
  /** Without the dot: `ts`, `md`. Empty for `Dockerfile`. */
  ext: string;
  content: string;
  /** Under a `*.spec.*` or `*.test.*` name. */
  isTest: boolean;
  /** Import and require specifiers, for JS and TS files; empty for anything else. */
  readonly imports: readonly string[];
}

export interface RuleContext {
  file: FileMeta;
  /** Every loaded file, by relative path, for rules that look across files. */
  files: ReadonlyMap<string, FileMeta>;
  /** Report a violation at a 1-based line and column. Suppression comments are applied for you. */
  violated(line: number, column: number, snippet: string): void;
  /** This file was inspected, past every scope gate and anchor. Counts toward the liveness floor. */
  checked(): Verdict;
  /** This file is out of scope. Claims no work. */
  skipped(): Verdict;
  /**
   * A file's syntax tree (TSESTree), parsed once and shared by every rule, then let go before the next
   * file. Needs `ast: true`. With a path (relative to the root, as in `files`), another loaded file's: for
   * a rule that follows an import or a re-export. That tree is kept until the run ends. Throws for a path
   * that is not loaded.
   */
  ast(path?: string): Ast;
  /** The project's import graph, built once per run. */
  graph(): ImportGraph;
  /** done.toml's `[tests]`: the test classes, by name. Empty when the project configures none. */
  readonly testClasses: TestClasses;
}

interface RuleBase {
  /** Kebab-case, unique. What suppressions, `--rule` and `[rules] skip` name. */
  id: string;
  /** One of `[rules] categories`; groups `--list`. */
  category: string;
  /** One line: what is wrong. */
  scold: string;
  /** How to fix it, one step per entry. */
  guidance: string[];
  documentation?: string;
  /** Globs of the files this rule sees. Default `[rules] include`. */
  files?: string[];
  /** `exclude`: never test files. `only`: only test files. Default: both. */
  tests?: "include" | "exclude" | "only";
  /**
   * Only the spec files of this test class (`[tests.<class>]` in done.toml). A project rule fails to
   * load when the class is not configured; a built-in one is then left out.
   */
  testClass?: TestClass;
  /** Fewest files the full scan must `checked()`. Default 1; 0 for a rule with nothing to inspect yet. */
  expected?: number;
  /** Each must find its marker somewhere in the tree, or the rule has drifted from what it guards. */
  anchors?: Array<(files: ReadonlyMap<string, FileMeta>) => boolean>;
  /** Until `date` violations are warnings; from that day on they fail the run. At most 90 days away. */
  warnUntil?: WarnUntil;
}

export interface CheckRule extends RuleBase {
  type: "check";
  /** The check calls `ctx.ast()`. Declared so a run with no such rule never loads a parser. */
  ast?: boolean;
  check(ctx: RuleContext): Verdict;
}

/** Every match of `pattern` (which must be global) is a violation. */
export interface PatternRule extends RuleBase {
  type: "pattern";
  pattern: RegExp;
  /**
   * Which text of a JS/TS file the pattern sees. `code` (default): not comments or literals.
   * `comments`: only comments, for directives like `@ts-ignore`. `all`: everything. Other files are
   * always seen whole.
   */
  scope?: "code" | "comments" | "all";
}

/** Every import specifier `pattern` matches is a violation. */
export interface ImportRule extends RuleBase {
  type: "import";
  pattern: RegExp;
}

export type Rule = CheckRule | PatternRule | ImportRule;

export interface Violation {
  rule: Rule;
  file: string;
  line: number;
  column: number;
  snippet: string;
}

/** 1-based line and column of a character offset. */
/** Extensions (no dot) of the files Bun runs as JS or TS, in the order an import resolves them. */
export const SCRIPT_EXTENSION_ORDER = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"] as const;
export const SCRIPT_EXTENSIONS: ReadonlySet<string> = new Set(SCRIPT_EXTENSION_ORDER);

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Where `specifier` is written, quoted, in `code` (source with its comments blanked: see
 * `maskComments`), searching from `after` so that repeated specifiers each land on their own line.
 */
export function importOffset(code: string, specifier: string, after = 0): number {
  const quoted = new RegExp(`["'\`]${escapeRegExp(specifier)}["'\`]`);
  const ahead = code.slice(after).search(quoted);
  return ahead === -1 ? Math.max(0, code.search(quoted)) : after + ahead;
}

export function position(content: string, offset: number): { line: number; column: number } {
  const before = content.slice(0, offset);
  const lineStart = before.lastIndexOf("\n") + 1;
  return { line: before.split("\n").length, column: offset - lineStart + 1 };
}

/** The trimmed line containing `offset`, cut to a readable length. */
export function snippetAt(content: string, offset: number, max = 120): string {
  const start = content.lastIndexOf("\n", offset - 1) + 1;
  const end = content.indexOf("\n", offset);
  const line = content.slice(start, end === -1 ? undefined : end).trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
