import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { spawnCaptured, type Stage, type StageOptions, type StageResult } from "am-i-done";

/**
 * Date code that is right in one time zone and wrong in another passes every run on the machine it
 * was written on. The suite runs in the host's own zone: UTC on most CI runners and servers, the
 * developer's zone on a laptop. So a spec that builds its expected value the way the code does, or
 * code that reads the local calendar, stays green wherever it was written and breaks where it was
 * not. The usual failure is not a far-off zone. It is UTC against the team's own zone, or an hour
 * either side of it.
 *
 * When the branch changes date code, this stage runs the unit specs that reach that code once per
 * zone in ZONES, with `TZ` set, and fails if any zone fails. It is the one place a zone is set:
 * pinning `TZ` for the whole suite (a preload, bunfig, a CI variable) to make it pass hides the bug
 * instead of fixing it, and also blinds this stage.
 *
 * 1. What changed: the diff from the merge base with BASE_REF, plus uncommitted and untracked files,
 *    all under the project's root when that is below the top of its repository.
 * 2. The trigger: a changed file in GRAPH_GLOBS whose text matches DATE_CODE. None, no run.
 * 3. Which specs: every spec that imports a trigger, directly or through other modules, found by
 *    walking the import graph back from the triggers (imports as Bun scans and resolves them, so
 *    workspace packages and tsconfig paths count). Specs matching NOT_UNIT are left out:
 *    integration and end-to-end tests are slow, and their own clocks and servers make zones noisy.
 * 4. The cap: at most MAX_SPECS, nearest to a trigger first. The rest are named in a warning.
 *
 * It does not fail when it cannot read the branch diff (no BASE_REF, a shallow clone): it warns and
 * runs nothing. In CI, fetch the base branch (`fetch-depth: 0`) so it can. A dynamic import with a
 * computed path, and a spec that reaches date code only through data, are not seen.
 */

/**
 * The zones every selected spec must pass in. Edit to your own: the zone your servers run (usually
 * UTC), your developers' and users' zones, one either side of those, and one east of UTC so a sign
 * error shows. Kolkata adds a half-hour offset with no daylight saving. The cost is this length
 * times the selected specs.
 */
export const ZONES = ["UTC", "America/New_York", "America/Chicago", "Europe/Berlin", "Asia/Kolkata"];
/** The branch the diff is taken against. */
export const BASE_REF = "origin/main";
/** Files in the import graph, specs included. */
const GRAPH_GLOBS = ["src/**/*.{ts,tsx,mts,cts}", "test/**/*.{ts,tsx,mts,cts}"];
/** Specs not run under the matrix. */
const NOT_UNIT = ["**/e2e/**", "**/integration/**", "**/*.{integration,e2e}.{spec,test}.*"];
export const MAX_SPECS = 40;

/** The Date API, `Intl`, `Temporal`, the process zone, or a date library. */
export const DATE_CODE = new RegExp(
  [
    String.raw`\bnew Date\b`,
    String.raw`\bDate\.(?:now|UTC|parse)\b`,
    String.raw`\.[gs]et(?:UTC)?(?:FullYear|Month|Date|Day|Hours|Minutes)\(`,
    String.raw`\.(?:getTimezoneOffset|toISOString|toLocaleString|toLocaleDateString|toLocaleTimeString)\(`,
    String.raw`\bIntl\.DateTimeFormat\b`,
    String.raw`\bTemporal\.`,
    String.raw`\bprocess\.env\.TZ\b`,
    String.raw`from\s*["'](?:luxon|dayjs|moment(?:-timezone)?|date-fns(?:-tz)?|@date-fns/[\w-]+)(?:/[^"']*)?["']`,
  ].join("|"),
);

const SPEC = /\.(?:spec|test)\.[cm]?tsx?$/;
const NOT_UNIT_GLOBS = NOT_UNIT.map((p) => new Bun.Glob(p));
/** In a `.ts` file `<T>() => x` is a generic arrow function; the `tsx` loader reads it as JSX and throws. */
const TYPESCRIPT = /\.[cm]?ts$/;
const loaders = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };

export const isUnitSpec = (path: string): boolean => SPEC.test(path) && !NOT_UNIT_GLOBS.some((g) => g.match(path));

type Env = StageOptions["env"];

function git(root: string, env: Env, args: string[]): { ok: boolean; out: string } {
  const result = Bun.spawnSync(["git", ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  return { ok: result.exitCode === 0, out: result.stdout.toString() };
}

/** Files under `root`, named from it, that differ from the merge base with BASE_REF, or why that cannot be read. */
export function changedFiles(root: string, env: Env): { files: string[] } | { blind: string } {
  const base = git(root, env, ["merge-base", "HEAD", BASE_REF]);
  if (!base.ok) return { blind: `no merge base with ${BASE_REF}` };
  // `--relative`: without it `git diff` names files from the top of the repository, `git ls-files` from `root`.
  // `-z`: without it git quotes a name that has non-ASCII letters, and the quoted name does not exist.
  const diff = git(root, env, ["diff", "--name-only", "--relative", "-z", "--no-renames", base.out.trim()]);
  const untracked = git(root, env, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const files = `${diff.out}\0${untracked.out}`.split("\0").filter((f) => f !== "" && existsSync(join(root, f)));
  return { files: [...new Set(files)].sort() };
}

export interface Graph {
  /** Every file scanned, named from the root. */
  files: Set<string>;
  /** File to the files that import it, all named from the root. */
  importers: Map<string, Set<string>>;
  /** Files whose imports could not be read: they add no edges. */
  unscannable: string[];
}

/** The reversed import graph of GRAPH_GLOBS. Imports that land outside the root or in node_modules are dropped. */
export function buildGraph(root: string): Graph {
  const real = realpathSync(root);
  const importers = new Map<string, Set<string>>();
  const unscannable: string[] = [];
  const files = new Set(GRAPH_GLOBS.flatMap((g) => [...new Bun.Glob(g).scanSync({ cwd: root })]));
  for (const file of files) {
    let specifiers: string[];
    try {
      // The scanner refuses a `#!` line, which a command's entry point starts with.
      const code = readFileSync(join(root, file), "utf8").replace(/^#!.*/, "");
      const transpiler = TYPESCRIPT.test(file) ? loaders.ts : loaders.tsx;
      specifiers = transpiler.scanImports(code).map((i) => i.path);
    } catch {
      unscannable.push(file);
      continue;
    }
    for (const specifier of specifiers) {
      let target: string;
      try {
        target = relative(real, realpathSync(Bun.resolveSync(specifier, join(real, dirname(file)))));
      } catch {
        continue; // a builtin, or a path that does not resolve
      }
      if (target.startsWith("..") || target.includes("node_modules/")) continue;
      const set = importers.get(target) ?? new Set();
      set.add(file);
      importers.set(target, set);
    }
  }
  return { files, importers, unscannable: unscannable.sort() };
}

/** Unit specs that reach `triggers`, nearest first (then by path), split at `max`. */
export function specsReaching(
  triggers: readonly string[],
  importers: Graph["importers"],
  max = MAX_SPECS,
): { run: string[]; left: string[] } {
  const depth = new Map(triggers.map((t) => [t, 0]));
  const queue = [...triggers];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    for (const importer of importers.get(file) ?? []) {
      if (depth.has(importer)) continue;
      depth.set(importer, (depth.get(file) ?? 0) + 1); // default-ok: a trigger starts at depth 0
      queue.push(importer);
    }
  }
  const specs = [...depth]
    .filter(([file]) => isUnitSpec(file))
    .sort(([a, da], [b, db]) => da - db || a.localeCompare(b))
    .map(([file]) => file);
  return { run: specs.slice(0, max), left: specs.slice(max) };
}

export async function sweep({
  root,
  env,
  signal,
}: Pick<StageOptions, "root" | "env" | "signal">): Promise<StageResult> {
  const changes = changedFiles(root, env);
  if ("blind" in changes) return { success: true, warnings: [`zone-matrix: ${changes.blind}, so nothing was swept`] };
  const graph = buildGraph(root);
  const triggers = changes.files.filter(
    (f) => graph.files.has(f) && DATE_CODE.test(readFileSync(join(root, f), "utf8")),
  );
  const warnings = graph.unscannable.map((f) => `zone-matrix: could not scan ${f} for imports`);
  if (triggers.length === 0) return { success: true, output: "no changed date code", warnings };

  const { run, left } = specsReaching(triggers, graph.importers);
  if (left.length > 0) warnings.push(`zone-matrix: ${left.length} more spec(s) reach the change: ${left.join(", ")}`);
  if (run.length === 0) return { success: true, output: `no unit spec reaches ${triggers.join(", ")}`, warnings };

  const failed: string[] = [];
  const output: string[] = [];
  for (const zone of ZONES) {
    const argv = [process.execPath, "test", ...run.map((s) => `./${s}`)];
    const result = await spawnCaptured(argv, { cwd: root, env: { ...env, TZ: zone }, signal });
    if (result.code === 0) continue;
    failed.push(zone);
    output.push(`--- TZ=${zone} ---\n${result.error ?? result.output}`);
  }
  const what = `${run.length} spec(s) reaching ${triggers.join(", ")}`;
  if (failed.length === 0) return { success: true, output: `${what} pass in ${ZONES.join(", ")}`, warnings };
  return { success: false, error: `${what} fail in ${failed.join(", ")}`, output: output.join("\n"), warnings };
}

export default {
  id: "zone-matrix",
  description: "When date code changed, the unit specs that reach it pass in every zone of ZONES",
  phase: "test",
  // Not pre-commit, where the built-in test stage is skipped; after it, so the two do not compete for cores.
  modes: ["default", "pre-push", "ci"],
  after: ["test"],
  command: sweep,
  onFailure: [
    "A spec passed in this host's zone and failed in another: the code or the spec depends on the process zone.",
    "Reproduce one zone: TZ=America/Chicago bun test <spec>.",
    "Read and build dates in an explicit zone, and build expected values from fixed instants, not the way the code does.",
    "Never set TZ to make it pass. A spec about a daylight-saving change can set TZ itself, saving and restoring it.",
  ],
} satisfies Stage;
