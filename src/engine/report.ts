import { formatDuration, type Style } from "../log.js";
import type { EngineResult, RuleTiming } from "./engine.js";
import type { Rule, Violation } from "./rule.js";

/** Violations shown per rule unless `--all`. */
export const SHOWN_PER_RULE = 10;

/** How many slowest rules a summary names. */
export const SLOWEST_RULES = 5;

export interface FormatOptions {
  all: boolean;
  style: Style;
  /** Print every rule's wall time, files visited and files checked. */
  timings?: boolean;
  /** Name a rule whose time exceeds this. 0: no slow-rule warning. */
  slowRuleMs?: number;
}

/** Rules whose wall time is over `budget`. Empty when the budget is 0. */
export function slowRules(timings: readonly RuleTiming[], budget: number): RuleTiming[] {
  return budget > 0 ? timings.filter((t) => t.ms > budget) : [];
}

/** Slowest first. */
export const bySlowest = (timings: readonly RuleTiming[]): RuleTiming[] => [...timings].sort((a, b) => b.ms - a.ms);

/** One line per rule: time, files visited, files checked. */
export function formatTimings(timings: readonly RuleTiming[], style: Style): string[] {
  return [
    style.dim("rule timings (slowest first):"),
    ...bySlowest(timings).map(
      (t) => `  ${t.id.padEnd(32)} ${formatDuration(t.ms).padStart(6)}  ${t.visited} visited, ${t.checked} checked`,
    ),
  ];
}

/** A rule over the budget, with the files that took longest. */
export function formatSlowRule(timing: RuleTiming, budget: number): string {
  const files = timing.slowest
    .slice(0, 3)
    .map((f) => `${f.path} ${formatDuration(f.ms)}`)
    .join(", ");
  const slowest = files === "" ? "" : `; slowest files: ${files}`;
  return `rule "${timing.id}" took ${formatDuration(timing.ms)} (budget ${formatDuration(budget)})${slowest}`;
}

/** The report: each rule's violations with its fix, then problems, then one line of counts. */
export function formatResult(result: EngineResult, options: FormatOptions): string {
  const { all, style } = options;
  const budget = options.slowRuleMs ?? 0;
  const lines = [
    ...groups(result.violations, "✗", style.red, all, style),
    ...groups(result.warnings, "⚠", style.yellow, all, style),
  ];
  if (result.problems.length > 0) {
    lines.push(style.red("✗ the rules themselves:"));
    // Every line is marked: the runner repeats only marked lines under a failed stage.
    for (const problem of result.problems) lines.push(...problem.split("\n").map((line) => `  ✗ ${line}`));
  }
  const slow = slowRules(result.timings, budget);
  for (const timing of slow) lines.push(style.yellow(`⚠ ${formatSlowRule(timing, budget)}`));
  if (options.timings === true || slow.length > 0) lines.push(...formatTimings(result.timings, style));
  const counts = [
    `${result.violations.length} violation(s)`,
    ...(result.warnings.length > 0 ? [`${result.warnings.length} warning(s)`] : []),
    ...(result.problems.length > 0 ? [`${result.problems.length} problem(s)`] : []),
  ];
  lines.push(style.dim(`${result.rules.length} rules over ${result.files} files: ${counts.join(", ")}`));
  return lines.join("\n");
}

function groups(
  violations: readonly Violation[],
  mark: string,
  paint: (s: string) => string,
  all: boolean,
  style: Style,
) {
  const byRule = Map.groupBy(violations, (v) => v.rule);
  return [...byRule].flatMap(([rule, group]) => {
    const due = rule.warnUntil !== undefined && mark === "⚠" ? `, blocks from ${rule.warnUntil.date}` : "";
    const shown = all ? group : group.slice(0, SHOWN_PER_RULE);
    return [
      paint(`${mark} ${rule.id} (${group.length}${due}) ${rule.scold}`),
      ...shown.map((v) => `  ${v.file}:${v.line}:${v.column}  ${style.dim(v.snippet)}`),
      ...(shown.length < group.length ? [style.dim(`  … and ${group.length - shown.length} more (--all)`)] : []),
      ...rule.guidance.map((g) => style.cyan(`  → ${g}`)),
      ...(rule.documentation === undefined ? [] : [style.dim(`  ${rule.documentation}`)]),
    ];
  });
}

/** `--list`: every rule, grouped by category with the category's gloss. */
export function formatCatalog(rules: readonly Rule[], categories: Record<string, string>, style: Style): string {
  const lines: string[] = [];
  for (const [category, gloss] of Object.entries(categories)) {
    const inCategory = rules.filter((r) => r.category === category);
    if (inCategory.length === 0) continue;
    lines.push(style.bold(`${category}`) + style.dim(` — ${gloss}`));
    for (const rule of inCategory) lines.push(`  ${rule.id.padEnd(32)} ${rule.scold}`);
  }
  lines.push(style.dim(`${rules.length} rules. Run one: doing-it-wrong --rule <id>`));
  return lines.join("\n");
}
