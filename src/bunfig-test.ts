import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface BunfigTest {
  preload?: unknown;
  coverage?: unknown;
  coverageThreshold?: unknown;
  root?: unknown;
  pathIgnorePatterns?: unknown;
  rerunEach?: unknown;
  reporter?: { junit?: unknown };
}

function bunfig(root: string): { test?: BunfigTest } {
  const path = join(root, "bunfig.toml");
  return Bun.TOML.parse(existsSync(path) ? readFileSync(path, "utf8") : "");
}

/** `bunfig.toml`'s `[test]` table, `{}` without one. */
export const bunfigTest = (root: string): BunfigTest => bunfig(root).test ?? {};

/**
 * `bunfig.toml` with coverage off, as text for `bun test --config=<file>`, or `undefined` where it is
 * off already. No flag does it: Bun ignores `--no-coverage`, and takes `coverageDir` over
 * `--coverage-dir`. Bun reads the paths in any config from the directory it runs in, so `preload` and
 * the rest work from wherever the file is.
 */
export function bunfigWithoutCoverage(root: string): string | undefined {
  const all = bunfig(root);
  return all.test?.coverage ? Bun.TOML.stringify({ ...all, test: { ...all.test, coverage: false } }) : undefined;
}
