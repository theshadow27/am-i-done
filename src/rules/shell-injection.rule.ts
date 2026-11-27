import type { Rule } from "../engine/rule.ts";

export default {
  id: "shell-injection",
  type: "pattern",
  category: "conventions",
  pattern: /\b(?:exec|execSync)\s*\(\s*`[^`]*\$\{/g,
  scope: "all",
  scold: "A value interpolated into a shell command string runs as shell if it contains shell syntax.",
  guidance: [
    "Pass an argument array instead: Bun.spawn([cmd, ...args]) or execFile(cmd, args).",
    "Or use Bun's `$` tagged template, which quotes each interpolated value.",
  ],
} satisfies Rule;
