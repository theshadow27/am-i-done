import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { loadConfig } from "../config.js";
import { loadRules, runEngine } from "../engine/engine.js";
import { formatCatalog, formatResult, SHOWN_PER_RULE } from "../engine/report.js";
import { styleFor } from "../log.js";
import { today } from "../today.js";
import type { Io } from "./am-i-done.js";

export const USAGE = `Usage: doing-it-wrong [paths...] [options]

Checks the project's rules: the built-in ones, and every *.rule.ts in [rules] dirs.

  paths            Only files under these paths (the liveness floor is then skipped)
  --rule <id>      Only this rule; repeatable
  --all            Show every violation, not the first ${SHOWN_PER_RULE} per rule
  --timings        Show wall time, files visited and files checked for each rule
  --list           List the rules by category
  -h, --help       Show this help`;

/** The doing-it-wrong command. Returns the exit code. */
export async function doingItWrong(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: {
      rule: { type: "string", multiple: true },
      all: { type: "boolean" },
      timings: { type: "boolean" },
      list: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    io.console.info(USAGE);
    return 0;
  }
  const config = await loadConfig(io.cwd);
  const set = await loadRules(config);
  const style = styleFor(io.env, io.isTTY);
  if (values.list) {
    io.console.info(formatCatalog(set.rules, config.rules.categories, style));
    return 0;
  }
  const result = await runEngine(config, set, {
    today: today(),
    ...(values.rule === undefined ? {} : { only: values.rule }),
    ...(positionals.length === 0 ? {} : { paths: positionals.map((p) => relative(config.root, resolve(io.cwd, p))) }),
  });
  const failed = result.violations.length > 0 || result.problems.length > 0;
  (failed ? io.console.error : io.console.info)(
    formatResult(result, {
      all: values.all ?? false,
      style,
      timings: values.timings ?? false,
      slowRuleMs: config.rules.slowRuleMs,
    }),
  );
  return failed ? 1 : 0;
}
