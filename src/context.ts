import type { Context } from "./types.ts";

type Env = Record<string, string | undefined>;

/** Set to something other than empty, `0` or `false`. */
const on = (value: string | undefined): boolean => value !== undefined && !["", "0", "false"].includes(value);

/** Variables that agent harnesses set in the shells they drive. */
const AGENT_VARS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "CURSOR_AGENT", "AGENT"];

/**
 * `ci` when a CI system says so, `ai` under an agent harness, else `sh`. `AM_I_DONE_AI` forces the
 * agent shape on (`1`) or off (`0`) for harnesses this list does not know.
 */
export function detectContext(env: Env): Context {
  if (on(env["CI"]) || on(env["GITHUB_ACTIONS"])) return "ci";
  const forced = env["AM_I_DONE_AI"];
  if (forced !== undefined) return on(forced) ? "ai" : "sh";
  return AGENT_VARS.some((name) => on(env[name])) ? "ai" : "sh";
}
