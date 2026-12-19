import { PLAIN, type Style } from "../log.js";
import { DOCTOR_CATEGORIES, type DoctorFinding, type DoctorReport } from "./types.js";

const CATEGORY_LABEL: Record<(typeof DOCTOR_CATEGORIES)[number], string> = {
  toolchain: "Toolchain",
  ci: "CI",
  agents: "Agents",
  architecture: "Architecture",
};

/** Human-readable report, grouped by category. Advisory: findings do not change the exit code. */
export function formatHuman(report: DoctorReport, style: Style = PLAIN): string {
  if (report.findings.length === 0) {
    return `Doctor: no recommendations for ${report.root}`;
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
  const [first, ...rest] = how.split("\n");
  if (rest.length === 0) return first ?? "";
  return [first ?? "", ...rest.map((line) => `         ${line}`)].join("\n");
}

/** Stable JSON for upgrade assistants and scripts. */
export function formatJson(report: DoctorReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
