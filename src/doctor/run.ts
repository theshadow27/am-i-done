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
  const findings = checks.flatMap(({ id, category, run }) => {
    const advice = run(snapshot);
    return advice === undefined ? [] : [{ id, category, ...advice }];
  });
  return { root, findings: sortFindings(findings), checks: checks.map((check) => check.id) };
}

export function sortFindings(findings: readonly DoctorFinding[]): DoctorFinding[] {
  return [...findings].sort(
    (left, right) =>
      DOCTOR_CATEGORIES.indexOf(left.category) - DOCTOR_CATEGORIES.indexOf(right.category) ||
      DOCTOR_PRIORITIES.indexOf(left.priority) - DOCTOR_PRIORITIES.indexOf(right.priority) ||
      left.id.localeCompare(right.id),
  );
}
