import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { z } from "zod";

/** Stage and rule ids: kebab-case, starting with a letter (`--only 2` means the second stage). */
export const ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export interface Loaded<T> {
  value: T;
  /** The file it came from, relative to the root it was loaded under. */
  file: string;
  /** The same file, absolute. */
  path: string;
}

/**
 * Import the default export of every `*.<suffix>.ts` directly inside each directory (not below it,
 * so helper folders stay out), validate it, and refuse duplicate ids. A directory that does not
 * exist contributes nothing. Files load in name order, directories in the order given.
 */
export async function loadModules<T extends { id: string }>(
  dirs: readonly string[],
  suffix: string,
  schema: z.ZodType<T>,
  root: string,
): Promise<Array<Loaded<T>>> {
  const loaded: Array<Loaded<T>> = [];
  const seen = new Map<string, string>();
  for (const dir of dirs.map((d) => resolve(root, d))) {
    if (!existsSync(dir)) continue;
    const names = [...new Bun.Glob(`*.${suffix}.ts`).scanSync({ cwd: dir })].sort();
    for (const name of names) {
      const path = join(dir, name);
      const file = relative(root, path);
      const exported: unknown = ((await import(path)) as { default?: unknown }).default;
      const parsed = schema.safeParse(exported);
      if (!parsed.success) {
        const problems = parsed.error.issues.map((i) => `  ${i.path.join(".") || "(default export)"}: ${i.message}`);
        throw new Error(`${file} must \`export default\` a valid ${suffix}:\n${problems.join("\n")}`);
      }
      const prior = seen.get(parsed.data.id);
      if (prior !== undefined)
        throw new Error(`${suffix} id "${parsed.data.id}" is defined twice: ${prior} and ${file}`);
      seen.set(parsed.data.id, file);
      loaded.push({ value: parsed.data, file, path });
    }
  }
  return loaded;
}
