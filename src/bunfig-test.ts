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

/** `bunfig.toml`'s `[test]` table, `{}` without one. */
export function bunfigTest(root: string): BunfigTest {
  const path = join(root, "bunfig.toml");
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  return (Bun.TOML.parse(text) as { test?: BunfigTest }).test ?? {};
}
