import type { OutputRule } from "./types.js";

export interface Finding {
  why: string;
  /** The spec `bun test` was printing under when the line appeared. */
  file?: string;
  line: string;
}

/** `bun test` prints each spec's path on a line of its own before that spec's output. */
const SPEC_HEADER = /^(\S+\.(?:spec|test)\.[cm]?[jt]sx?):\s*$/;

/** Every line of `output` that a rule matches, with the spec it appeared under. */
export function scanOutput(output: string, rules: readonly OutputRule[]): Finding[] {
  const findings: Finding[] = [];
  let file: string | undefined;
  for (const raw of output.split("\n")) {
    const line = Bun.stripANSI(raw);
    const header = SPEC_HEADER.exec(line)?.[1];
    if (header !== undefined) file = header;
    const rule = header === undefined ? rules.find((r) => r.pattern.test(line)) : undefined;
    if (rule !== undefined)
      findings.push({ why: rule.why, ...(file === undefined ? {} : { file }), line: line.trim() });
  }
  return findings;
}

/** A count, then one line per spec, then each distinct fix. */
export function describeFindings(findings: readonly Finding[]): string {
  const byFile = Map.groupBy(findings, (f) => f.file ?? "(no spec header)");
  const lines = [`${findings.length} unacceptable line(s) in output that otherwise passed:`];
  for (const [file, group] of byFile) lines.push(`  ${file}  ×${group.length}  ${group[0]?.line}`);
  for (const why of new Set(findings.map((f) => f.why))) lines.push(`  → ${why}`);
  return lines.join("\n");
}

/** React's warnings that a test asserted on a screen that had not settled. */
export const REACT_ACT: readonly OutputRule[] = [
  {
    pattern: /not wrapped in act\(\.\.\.\)/,
    why: "A React update ran outside act(): wrap the interaction in act(), or await findBy*/waitFor, so the test asserts on a settled screen.",
  },
  {
    pattern: /overlapping act\(\) calls/,
    why: "An earlier test timed out inside act() and left it open: fix the first failure above, not these.",
  },
];

/**
 * Biome exits 0 for an info-level diagnostic it will not fix by itself (usually one with an unsafe
 * fix), so after `--write` such a line means work left undone.
 */
export const BIOME_LEFTOVERS: readonly OutputRule[] = [
  {
    pattern: /^\S.*? (?:lint|assist)\/[A-Za-z]+\/[A-Za-z]+/,
    why: "Biome left a diagnostic that --write did not fix: read it with `bunx biome check <file>`, then fix the code or turn the rule off for that path in biome.json and say why.",
  },
];
