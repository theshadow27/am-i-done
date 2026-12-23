import { type Dirent, readdirSync, realpathSync, type Stats, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

import { bunfigTest } from "./bunfig-test.js";
import { matchesAny } from "./engine/files.js";

/**
 * The spec files `bun test` runs when it is named none, found the way it finds them: a walk of the
 * disk. git has no say in it. Bun runs a spec `.gitignore` hides and passes over a tracked one in a
 * dot directory, so a list taken from git would leave the first untested with every stage green.
 *
 * Bun cannot be asked: it prints no list without loading every spec, which for an integration spec
 * can start a server. A spec holds this walk to a real run instead, over a tree of the awkward cases
 * (Bun 1.4.5 and 1.5.0 agree).
 */

const SPEC = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/i;
/** A name `bun test` takes for a spec, wherever it is and in any case (`a.Test.ts`). */
export const isSpecName = (path: string): boolean => SPEC.test(path);

/**
 * Whether Bun runs the spec when it is named. It finds `a.spec.TS` by itself, but given that path it
 * runs nothing, and says so only if no other path matched.
 */
export const runsWhenNamed = (path: string): boolean => !/[A-Z]/.test(extname(path));

/** What `read` returns, or `instead` for the error codes it names. Any other error is thrown. */
export function reading<T>(read: () => T, instead: Partial<Record<"EACCES" | "EPERM" | "ELOOP", T>>): T {
  try {
    return read();
  } catch (error) {
    const known = Object.entries(instead).find(([code]) => code === (error as { code?: unknown }).code);
    if (known === undefined) throw error;
    return known[1];
  }
}

/** `value` for what may not be read: `EACCES` by its mode, `EPERM` by the system (macOS guards some folders). */
export const unreadable = <T>(value: T): { EACCES: T; EPERM: T } => ({ EACCES: value, EPERM: value });

/** What `path` leads to: `undefined` for a link to nothing or to itself, `locked` where permissions hide it. */
const look = (path: string): Stats | "locked" | undefined =>
  reading<Stats | "locked" | undefined>(() => statSync(path, { throwIfNoEntry: false }), {
    ...unreadable("locked" as const),
    ELOOP: undefined,
  });

/**
 * `path` with its links resolved, or as it is where it may not be read: Bun 1.4 opens a file to
 * resolve it. `bun test` too reports such a spec by each path that leads to it.
 */
const resolved = (path: string): string => reading(() => realpathSync(path), unreadable(path));

/** A directory's entries, none if it may not be read: Bun passes over one too, and does not say so. */
const entries = (directory: string): Dirent[] =>
  reading(() => readdirSync(directory, { withFileTypes: true }), unreadable([]));

/**
 * Paths relative to `root`, sorted. Links are followed, as Bun follows them, but each file is listed
 * once: under its own path if the walk reaches that, else under the first link to it. A spec that is
 * there and may not be read is listed, because Bun fails on it.
 */
export function discoverSpecs(root: string): string[] {
  const { root: scanned, pathIgnorePatterns } = bunfigTest(root);
  const ignored = [pathIgnorePatterns].flat().filter((p): p is string => typeof p === "string");
  const found: string[] = [];
  const seen = new Set<string>();
  /** Links wait until everything reached without one is listed. */
  const links: string[] = [];
  const enter = (path: string) => {
    // A pattern that matches a directory keeps Bun out of it.
    if (matchesAny(ignored, relative(root, path))) return;
    const stat = look(path);
    if (stat === undefined) return;
    const target = resolved(path);
    if (seen.has(target)) return;
    seen.add(target);
    if (stat !== "locked" && stat.isDirectory()) walk(path);
    else if (stat !== "locked" || isSpecName(path)) found.push(relative(root, path));
  };
  const walk = (directory: string) => {
    for (const entry of entries(directory)) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) links.push(path);
      else if (wanted(entry)) enter(path);
    }
  };
  enter(typeof scanned === "string" ? resolve(root, scanned) : resolve(root));
  for (let link = links.shift(); link !== undefined; link = links.shift()) {
    const stat = look(link);
    const directory = typeof stat === "object" && stat.isDirectory();
    if (directory ? enterable(link) : isSpecName(link)) enter(link);
  }
  return found.sort();
}

const enterable = (path: string): boolean => !/(?:^|\/)(?:\.[^/]*|node_modules)$/i.test(path);
const wanted = (entry: Dirent): boolean =>
  entry.isDirectory() ? enterable(entry.name) : entry.isFile() && isSpecName(entry.name);
