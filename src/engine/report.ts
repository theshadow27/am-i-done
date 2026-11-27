import type { Style } from "../log.ts";
import type { EngineResult } from "./engine.ts";
import type { Rule, Violation } from "./rule.ts";

/** Violations shown per rule unless `--all`. */
export const SHOWN_PER_RULE = 10;

/** The report: each rule's violations with its fix, then problems, then one line of counts. */
export function formatResult(result: EngineResult, { all, style }: { all: boolean; style: Style }): string {
  const lines = [
    ...groups(result.violations, "✗", style.red, all, style),
    ...groups(result.warnings, "⚠", style.yellow, all, style),
  ];
  if (result.problems.length > 0) {
    lines.push(style.red("✗ the rules themselves:"));
    for (const problem of result.problems) lines.push(`  ${problem}`);
  }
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
