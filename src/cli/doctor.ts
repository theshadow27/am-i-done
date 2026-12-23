import { parseArgs } from "node:util";

import { formatHuman, formatJson } from "../doctor/format.js";
import { targetRoot } from "../doctor/inspect.js";
import { runDoctor } from "../doctor/run.js";
import { styleFor } from "../log.js";
import type { Io } from "./am-i-done.js";

export const USAGE = `Usage: am-i-done doctor [path] [options]

Scans the repository and reports upgrade and best-practice recommendations. Advisory: a scan
exits 0 whatever it finds, and 2 for bad arguments or a path that is not a readable directory. A
normal am-i-done run never prints this report. Upgrades are measured against the release doctor runs
from: bunx am-i-done@latest doctor compares with the newest.

  path         Repository to scan (default: the project root, or the current directory)
  --json       Print the report as JSON
  -h, --help   Show this help`;

/** `am-i-done doctor`. Returns the exit code. */
export async function doctor(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    io.console.info(USAGE);
    return 0;
  }
  if (positionals.length > 1) throw new Error("doctor takes at most one path");
  const root = targetRoot(io.cwd, positionals[0]);
  const report = runDoctor(root);
  const style = styleFor(io.env, io.isTTY);
  io.console.info(values.json ? formatJson(report) : formatHuman(report, style));
  return 0;
}
