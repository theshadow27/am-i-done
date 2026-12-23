import { existsSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative } from "node:path";

import { importsUnread } from "./engine/files.js";
import type { FileMeta } from "./engine/rule.js";

/**
 * The files a spec loads, for the spec cache, which must know all of them or not vouch for the spec.
 *
 * Not the rules' import graph: that one follows an import to a file it checks and drops every other,
 * which is right for a cycle and would here pass a file nobody watches off as no file at all. This one
 * asks Bun where an import lands, links resolved, and says `undefined` when that is not a file whose
 * content the cache hashes, a builtin, or an installed package, which the lockfile stands for.
 */
export interface SpecInputs {
  /** The project files `specifiers` land on when a file in `directory` imports them. */
  resolve(specifiers: readonly string[], directory: string): string[] | undefined;
  /** `starts` and all they import, transitively. */
  closure(starts: readonly string[]): Set<string> | undefined;
}

/** Files that load others. One that is not among the scanned scripts has imports nobody has read. */
const LOADS_OTHERS = /\.(?:html?|[cm]?[jt]sx?)$/i;

const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;

/**
 * Whether `specifier` names a package installed at or above `directory`. Where an import lands does not
 * say so: a path, or an alias from tsconfig.json, can lead into some other project's node_modules.
 */
function isInstalled(specifier: string, directory: string): boolean {
  const name = /^(?![./]|file:)(?:@[^/]+\/)?[^/]+/.exec(specifier)?.[0];
  if (name === undefined) return false;
  for (let at = directory; ; at = dirname(at)) {
    if (existsSync(join(at, "node_modules", name))) return true;
    if (at === dirname(at)) return false;
  }
}

/** Every answer Bun has: a package may name one file for `import` and another for `require`. */
function answers(specifier: string, directory: string): string[] {
  const ask = [
    () => Bun.resolveSync(specifier, directory),
    () => createRequire(join(directory, "importer")).resolve(specifier),
  ];
  return ask.flatMap((resolve) => {
    try {
      return [resolve()];
    } catch {
      return [];
    }
  });
}

/** `files`: the project's scripts. `known`: every file the cache can hash. Both by path relative to `root`. */
export function specInputs(root: string, files: ReadonlyMap<string, FileMeta>, known: ReadonlySet<string>): SpecInputs {
  const top = realpathSync(root);
  /** The project file at `answer`; `null` for what needs no watching. */
  const landing = (answer: string, specifier: string, directory: string): string | null | undefined => {
    if (!isAbsolute(answer)) return null; // `node:fs`, `bun:test`, `data:…`
    const path = isFile(answer) ? answer : answer.replace(/\?.*$/s, "");
    if (!isFile(path)) return undefined;
    const file = relative(top, realpathSync(path));
    if (known.has(file)) return LOADS_OTHERS.test(file) && !files.has(file) ? undefined : file;
    return isInstalled(specifier, directory) ? null : undefined;
  };

  const resolved = new Map<string, string[] | undefined>();
  const resolveOne = (specifier: string, directory: string): string[] | undefined => {
    const key = `${directory}\0${specifier}`;
    if (resolved.has(key)) return resolved.get(key);
    const landings = answers(specifier, directory).map((answer) => landing(answer, specifier, directory));
    const unseen = landings.length === 0 || landings.includes(undefined);
    const found = unseen ? undefined : landings.filter((l): l is string => typeof l === "string");
    resolved.set(key, found);
    return found;
  };
  const resolve = (specifiers: readonly string[], directory: string): string[] | undefined => {
    const found = specifiers.map((s) => resolveOne(s, directory));
    return found.includes(undefined) ? undefined : (found as string[][]).flat();
  };

  /** What a file imports; it does so from where it really is. Data imports nothing. */
  const imported = new Map<string, string[] | undefined>();
  const importsOf = (path: string): string[] | undefined => {
    const file = files.get(path);
    if (file === undefined) return [];
    if (!imported.has(path))
      imported.set(path, importsUnread(file) ? undefined : resolve(file.imports, dirname(realpathSync(file.path))));
    return imported.get(path);
  };
  return {
    resolve,
    closure(starts) {
      const seen = new Set(starts);
      // A Set is walked in the order it grows, so this reaches what is added on the way.
      for (const path of seen) {
        const imports = importsOf(path);
        if (imports === undefined) return undefined;
        for (const to of imports) seen.add(to);
      }
      return seen;
    },
  };
}
