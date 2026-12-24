import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { importsUnread } from "./engine/files.js";
import type { FileMeta } from "./engine/rule.js";
import { gitIn, placeInRepository } from "./fingerprint.js";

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

/** `directory` and every one above it. */
function directoriesUp(directory: string): string[] {
  const above = dirname(directory);
  return above === directory ? [directory] : [directory, ...directoriesUp(above)];
}

const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile();

/**
 * Whether `real`, where `specifier` lands, is part of a package installed in one of `directories`: it
 * takes both the name and the place. A path, or an alias from tsconfig.json, can lead into some other
 * project's node_modules; and a name can lead out of ours, to a sibling in the workspace or a package
 * that was linked, whose files are edited in place.
 */
function isInstalled(specifier: string, directories: readonly string[], real: string): boolean {
  const name = /^(?![./]|file:)(?:@[^/]+\/)?[^/]+/.exec(specifier)?.[0];
  if (name === undefined || !real.includes("/node_modules/")) return false;
  return directories.some((at) => {
    const installed = join(at, "node_modules", name);
    return existsSync(installed) && real.startsWith(`${realpathSync(installed)}/`);
  });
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

/** `configs` and every tsconfig they extend, whatever its name, also one from a package. */
export function withExtended(configs: readonly string[]): string[] {
  const all = new Set(configs.filter(isFile).map((path) => realpathSync(path)));
  for (const path of all) {
    let parsed: unknown;
    try {
      parsed = Bun.JSONC.parse(readFileSync(path, "utf8"));
    } catch {
      continue; // Its content counts; Bun cannot read more from it either.
    }
    const bases = [(parsed as { extends?: unknown } | null)?.extends].flat();
    for (const base of bases.filter((b) => typeof b === "string")) {
      const from = /^[./]/.test(base)
        ? [dirname(path)]
        : directoriesUp(dirname(path)).map((d) => join(d, "node_modules"));
      const candidates = from.flatMap((d) => ["", ".json", "/tsconfig.json"].map((end) => resolve(d, base) + end));
      for (const found of candidates.filter(isFile)) all.add(realpathSync(found));
    }
  }
  return [...all].sort();
}

/** `files`: the project's scripts. `known`: every file the cache can hash. Both by path relative to `root`. */
export function specInputs(root: string, files: ReadonlyMap<string, FileMeta>, known: ReadonlySet<string>): SpecInputs {
  const top = realpathSync(root);
  /** No install further up counts: the lockfile that stands for it is none the cache reads. */
  const repository = realpathSync(placeInRepository(gitIn(root))?.top ?? root);
  const installs = (directory: string) =>
    directoriesUp(directory).filter((at) => `${at}/`.startsWith(`${repository}/`));
  /** The project file at `answer`; `null` for what needs no watching. */
  const landing = (answer: string, specifier: string, directory: string): string | null | undefined => {
    if (!isAbsolute(answer)) return null; // `node:fs`, `bun:test`, `data:…`
    const path = isFile(answer) ? answer : answer.replace(/\?.*$/s, "");
    if (!isFile(path)) return undefined;
    const real = realpathSync(path);
    const file = relative(top, real);
    if (known.has(file)) return LOADS_OTHERS.test(file) && !files.has(file) ? undefined : file;
    return isInstalled(specifier, installs(directory), real) ? null : undefined;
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
  const resolveAll = (specifiers: readonly string[], directory: string): string[] | undefined => {
    const found = specifiers.map((s) => resolveOne(s, directory));
    return found.includes(undefined) ? undefined : (found as string[][]).flat();
  };

  /** What a file imports; it does so from where it really is. Data imports nothing. */
  const imported = new Map<string, string[] | undefined>();
  const importsOf = (path: string): string[] | undefined => {
    const file = files.get(path);
    if (file === undefined) return [];
    if (!imported.has(path))
      imported.set(path, importsUnread(file) ? undefined : resolveAll(file.imports, dirname(realpathSync(file.path))));
    return imported.get(path);
  };
  return {
    resolve: resolveAll,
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
