import { PLAIN, type Style } from "../log.js";
import { DOCTOR_CATEGORIES, type DoctorFinding, type DoctorReport } from "./types.js";

const CATEGORY_LABEL: Record<(typeof DOCTOR_CATEGORIES)[number], string> = {
  toolchain: "Toolchain",
  ci: "CI",
  tests: "Tests",
  agents: "Agents",
};

/** How changes are reviewed and merged is not in any config file, so doctor names the guide instead of guessing. */
export const GUIDE =
  "Not scanned: how changes are reviewed and merged. For those practices see section 8 of docs/bootstrap.md in this package, or https://github.com/theshadow27/am-i-done/blob/main/docs/bootstrap.md";

/** Human-readable report, grouped by category. Advisory: findings do not change the exit code. */
export function formatHuman(report: DoctorReport, style: Style = PLAIN): string {
  if (report.findings.length === 0) {
    return `Doctor: no recommendations for ${report.root}\n\n${style.dim(GUIDE)}`;
  }
  const lines = [`Doctor: ${report.findings.length} recommendation(s) for ${report.root}`];
  for (const category of DOCTOR_CATEGORIES) {
    const group = report.findings.filter((finding) => finding.category === category);
    if (group.length === 0) continue;
    lines.push("", style.bold(CATEGORY_LABEL[category]));
    for (const finding of group) lines.push(...formatFinding(finding, style));
  }
  lines.push(
    "",
    style.dim(GUIDE),
    style.dim("Advisory only: doctor does not change the tree, and a normal am-i-done run does not print this."),
  );
  return lines.join("\n");
}

function formatFinding(finding: DoctorFinding, style: Style): string[] {
  return [
    `  ${style.cyan(finding.id)}  [${finding.priority}]  ${finding.title}`,
    `    Detected: ${finding.detected}`,
    `    Why: ${finding.why}`,
    `    How: ${indentHow(finding.how)}`,
  ];
}

function indentHow(how: string): string {
  return how.replaceAll("\n", "\n         ");
}

/** Stable JSON for upgrade assistants and scripts. */
export function formatJson(report: DoctorReport): string {
  return JSON.stringify(report, null, 2);
}
