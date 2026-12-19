import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Whether `bunfig.toml` at `root` configures `name`: a `[name]` table, a `[name.child]`, or a
 * `[[name.child]]`. A commented-out header does not count. The stage turns on only where the
 * project opted in, the way `lint` turns on only where there is a `biome.json`.
 */
export function bunfigHas(root: string, name: "lint" | "fmt"): boolean {
  const path = join(root, "bunfig.toml");
  if (!existsSync(path)) return false;
  const header = new RegExp(`^\\[{1,2}${name}(?:\\.[^\\]]+)?\\]{1,2}$`);
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const code = line.replace(/#.*$/, "").trim();
    if (header.test(code)) return true;
  }
  return false;
}
