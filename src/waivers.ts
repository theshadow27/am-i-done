import { z } from "zod";

/**
 * Waivers: every way to let something not block. A suppression comment, a `[stages]` or `[rules]`
 * skip entry, and a `warnUntil` must each say why and, under `[suppression] require_issue`, cite the
 * issue that tracks the exception, so it is visible where it is written and has somewhere to end. A
 * `warnUntil` may be at most {@link WARN_MAX_DAYS} days away: a grace period, not a switch.
 */

export const WARN_MAX_DAYS = 90;

/** `#123`, or a link with a path. */
const ISSUE = /(?:^|[\s(])#[1-9]\d*\b|https?:\/\/[^\s/]+\/\S+/;

export const citesIssue = (text: string): boolean => ISSUE.test(text);

export interface WarnUntil {
  /** `YYYY-MM-DD`: from this day on, a failure blocks. */
  date: string;
  /** Why it does not block yet, with the issue that tracks it. */
  reason: string;
}

export const warnUntilSchema = z.strictObject({ date: z.iso.date(), reason: z.string().min(1) });

/** `date` plus `days`, as `YYYY-MM-DD`. */
export function addDays(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/** What is wrong with `owner`'s `warnUntil`, if anything. */
export function warnUntilProblems(
  owner: string,
  warn: WarnUntil | undefined,
  { today, requireIssue }: { today: string; requireIssue: boolean },
): string[] {
  if (warn === undefined) return [];
  const latest = addDays(today, WARN_MAX_DAYS);
  return [
    ...(warn.date > latest
      ? [`${owner}: warnUntil ${warn.date} is more than ${WARN_MAX_DAYS} days away (latest ${latest})`]
      : []),
    ...(requireIssue && !citesIssue(warn.reason)
      ? [`${owner}: warnUntil's reason must cite an issue (#123 or a URL)`]
      : []),
  ];
}
