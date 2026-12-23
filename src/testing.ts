import type { Logger } from "./types.js";

/** A logger that records every line, one string per call, prefixed with its level. */
export function recordingLogger(): Logger & { lines: string[]; text(): string } {
  const lines: string[] = [];
  const at =
    (level: string) =>
    (...args: unknown[]) =>
      void lines.push(`${level} ${args.map(String).join(" ")}`);
  return {
    lines,
    text: () => lines.join("\n"),
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
  };
}

/**
 * Whether `pid` is gone, waiting up to `limitMs` for it. Signal 0 reaches a process until it has been
 * torn down and reaped, some milliseconds after SIGKILL on a loaded host, so asking once, straight
 * after the kill, fails on a process that will never run again. One that survived is still there at
 * the limit.
 */
export async function processGone(pid: number, limitMs = 2000): Promise<boolean> {
  const answers = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  const end = performance.now() + limitMs;
  while (answers() && performance.now() < end) await Bun.sleep(10);
  return !answers();
}
