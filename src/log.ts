import { appendFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import type { Context, Logger } from "./types.js";

type Paint = (text: string) => string;
export interface Style {
  bold: Paint;
  dim: Paint;
  red: Paint;
  green: Paint;
  yellow: Paint;
  cyan: Paint;
}

const sgr =
  (open: number, close: number): Paint =>
  (text) =>
    `\x1b[${open}m${text}\x1b[${close}m`;
const plain: Paint = (text) => text;

export const PLAIN: Style = { bold: plain, dim: plain, red: plain, green: plain, yellow: plain, cyan: plain };
export const COLOR: Style = {
  bold: sgr(1, 22),
  dim: sgr(2, 22),
  red: sgr(31, 39),
  green: sgr(32, 39),
  yellow: sgr(33, 39),
  cyan: sgr(36, 39),
};

/** Colour when stdout is a terminal, unless `NO_COLOR`; `FORCE_COLOR` turns it on anyway. */
export function styleFor(env: Record<string, string | undefined>, isTTY: boolean): Style {
  if (env["FORCE_COLOR"] !== undefined && env["FORCE_COLOR"] !== "0") return COLOR;
  return isTTY && env["NO_COLOR"] === undefined ? COLOR : PLAIN;
}

export const consoleLogger: Logger = console;

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** A logger that holds every line until `flush()` replays them, in order, into `target`. */
export function bufferedLogger(target: Logger): Logger & { flush(): void } {
  const lines: Array<() => void> = [];
  const hold =
    (level: keyof Logger) =>
    (...args: unknown[]) =>
      void lines.push(() => target[level](...args));
  return {
    debug: hold("debug"),
    info: hold("info"),
    warn: hold("warn"),
    error: hold("error"),
    flush: () => {
      for (const line of lines.splice(0)) line();
    },
  };
}

/** Run logs kept in the out dir; the oldest beyond this are removed. */
export const KEPT_LOGS = 20;

export interface RunOutput {
  /** Where the run's detail goes. */
  log: Logger;
  /** One short line a person or agent watching the console should see, whatever the context. */
  progress(line: string): void;
  /** End of run. Returns the path of the kept log when there is one to read. */
  finish(success: boolean): string | undefined;
}

/**
 * Under an agent the detail goes to a file and the console gets only progress, warnings and errors,
 * so a passing run costs a few lines of context and a failing one names the file to read. The file
 * is deleted when the run passes. Everywhere else the console gets everything.
 */
export function runOutput(context: Context, outDir: string, console: Logger = consoleLogger): RunOutput {
  if (context !== "ai") return { log: console, progress: () => {}, finish: () => undefined };
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(outDir, `run-${stamp}-${crypto.randomUUID().slice(0, 8)}.log`);
  const write =
    (level: keyof Logger, echo: boolean) =>
    (...args: unknown[]) => {
      const line = args.map((a) => (typeof a === "string" ? a : Bun.inspect(a))).join(" ");
      appendFileSync(path, `${Bun.stripANSI(line)}\n`);
      if (echo) console[level](...args);
    };
  return {
    log: {
      debug: write("debug", false),
      info: write("info", false),
      warn: write("warn", true),
      error: write("error", true),
    },
    progress: (line) => console.info(line),
    finish: (success) => {
      if (success) rmSync(path, { force: true });
      pruneLogs(outDir);
      return success ? undefined : path;
    },
  };
}

function pruneLogs(outDir: string): void {
  const logs = readdirSync(outDir)
    .filter((name) => name.startsWith("run-") && name.endsWith(".log"))
    .sort();
  for (const name of logs.slice(0, Math.max(0, logs.length - KEPT_LOGS))) rmSync(join(outDir, name), { force: true });
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}
