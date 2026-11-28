import type { Rule } from "../engine/rule.js";

export default {
  id: "shell-injection",
  type: "pattern",
  category: "conventions",
  // A command string built from a value, by interpolation or `+`, handed to `exec`/`execSync`, or to
  // a shell's `-c` through `spawn`, `execFile` or `Bun.spawn`. `exec` as a method is someone else's
  // (`db.exec`, `regex.exec`) unless the receiver is child_process by a usual name. A string built
  // earlier and passed by name is beyond a pattern.
  pattern:
    /(?:(?<![.\w$])|(?<=\b(?:child_process|childProcess|cp)\.))(?:exec|execSync)\s*\(\s*(?:`[^`]*\$\{|["'][^"'\n]*["']\s*\+)|\b(?:spawn|spawnSync|execFile|execFileSync|Bun\.spawn|Bun\.spawnSync)\s*\(\s*\[?\s*["'](?:\/bin\/)?(?:ba|z|da)?sh["']\s*,\s*\[?\s*["']-c["']\s*,\s*(?:`[^`]*\$\{|["'][^"'\n]*["']\s*\+)/g,
  scope: "all",
  scold: "A value interpolated into a shell command string runs as shell if it contains shell syntax.",
  guidance: [
    "Pass an argument array instead: Bun.spawn([cmd, ...args]) or execFile(cmd, args).",
    "Or use Bun's `$` tagged template, which quotes each interpolated value.",
  ],
} satisfies Rule;
