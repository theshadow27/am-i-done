import { CHECKS } from "./checks.js";
import { inspect } from "./inspect.js";
import {
  DOCTOR_CATEGORIES,
  DOCTOR_PRIORITIES,
  type DoctorCheck,
  type DoctorFinding,
  type DoctorReport,
} from "./types.js";

/** Scan `root` with `checks` (the built-in registry by default) and return a sorted report. */
export function runDoctor(root: string, checks: readonly DoctorCheck[] = CHECKS): DoctorReport {
  const snapshot = inspect(root);
  const findings = sortFindings(checks.flatMap((entry) => entry.run(snapshot)));
  return { root, findings, checks: checks.map((entry) => entry.id) };
}

export function sortFindings(findings: readonly DoctorFinding[]): DoctorFinding[] {
  return [...findings].sort((left, right) => {
    const category = DOCTOR_CATEGORIES.indexOf(left.category) - DOCTOR_CATEGORIES.indexOf(right.category);
    if (category !== 0) return category;
    const priority = DOCTOR_PRIORITIES.indexOf(left.priority) - DOCTOR_PRIORITIES.indexOf(right.priority);
    if (priority !== 0) return priority;
    return left.id.localeCompare(right.id);
  });
}
