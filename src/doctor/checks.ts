import { allDeps, bunfigHas, bunfigPreloadsTmp, isTestFile } from "./inspect.js";
import type { DoctorCheck, DoctorFinding, DoctorSnapshot } from "./types.js";

/** Built-in checks. Append here to extend doctor; the runner and formatter stay unchanged. */
export const CHECKS: readonly DoctorCheck[] = [
  check("missing-package-json", "toolchain", missingPackageJson),
  check("invalid-package-json", "toolchain", invalidPackageJson),
  check("missing-done-toml", "toolchain", missingDoneToml),
  check("invalid-done-toml", "toolchain", invalidDoneToml),
  check("missing-bunfig", "toolchain", missingBunfig),
  check("invalid-bunfig", "toolchain", invalidBunfig),
  check("missing-am-i-done-dependency", "toolchain", missingDependency),
  check("outdated-am-i-done", "toolchain", outdatedPackage),
  check("missing-am-i-done-script", "toolchain", missingScript),
  check("unpinned-bun", "toolchain", unpinnedBun),
  check("legacy-linter", "toolchain", legacyLinter),
  check("missing-bun-lint", "toolchain", missingBunLint),
  check("missing-bun-fmt", "toolchain", missingBunFmt),
  check("missing-tsconfig", "toolchain", missingTsconfig),
  check("loosened-gate", "toolchain", loosenedGate),
  check("missing-tmp-preload", "toolchain", missingTmpPreload),
];

function check(id: string, category: DoctorCheck["category"], run: DoctorCheck["run"]): DoctorCheck {
  return { id, category, run };
}

function finding(
  id: string,
  category: DoctorFinding["category"],
  priority: DoctorFinding["priority"],
  title: string,
  detected: string,
  why: string,
  how: string,
): DoctorFinding {
  return { id, category, priority, title, detected, why, how };
}

function missingPackageJson(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.rootManifest !== undefined || snapshot.packageJsonError !== undefined) return [];
  return [
    finding(
      "missing-package-json",
      "toolchain",
      "high",
      "The project has no package.json",
      "no package.json at the project root",
      "Doctor and the gate both read package.json for scripts, the Bun pin, and dependencies.",
      "Add a package.json, then rerun `am-i-done doctor`.",
    ),
  ];
}

function invalidPackageJson(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.packageJsonError === undefined) return [];
  return [
    finding(
      "invalid-package-json",
      "toolchain",
      "high",
      "package.json cannot be parsed",
      `package.json: ${snapshot.packageJsonError}`,
      "Doctor and the gate both read package.json for scripts, the Bun pin, and dependencies.",
      "Fix package.json so it is valid JSON, then rerun `am-i-done doctor`.",
    ),
  ];
}

function missingDoneToml(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.doneToml !== undefined) return [];
  return [
    finding(
      "missing-done-toml",
      "toolchain",
      "high",
      "The project has no done.toml",
      "no done.toml at the project root",
      "Without done.toml the gate still runs on defaults, but init is what writes the scripts, the example rule, and the ignore entry the rest of the setup expects.",
      "bunx am-i-done init\nbun run am-i-done",
    ),
  ];
}

function invalidDoneToml(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.doneTomlError === undefined) return [];
  return [
    finding(
      "invalid-done-toml",
      "toolchain",
      "high",
      "done.toml is invalid",
      snapshot.doneTomlError,
      "An invalid done.toml fails the gate before any stage runs.",
      "Fix the named keys in done.toml. Every skip and waiver needs a reason that cites an issue.",
    ),
  ];
}

function missingBunfig(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.bunfig !== undefined) return [];
  if (
    snapshot.rootManifest === undefined &&
    snapshot.sourceFileCount === 0 &&
    snapshot.biomeConfig === undefined &&
    !snapshot.hasEslint
  )
    return [];
  return [
    finding(
      "missing-bunfig",
      "toolchain",
      "medium",
      "The project has no bunfig.toml",
      "no bunfig.toml at the project root",
      "bun-lint, bun-fmt, and the tmp preload turn on from tables in bunfig.toml. A missing file leaves those stages off even when another linter config is present.",
      '[lint]\nmaxWarnings = 0\n[fmt]\nprintWidth = 120\n[test]\npreload = ["am-i-done/tmp/preload"]',
    ),
  ];
}

function invalidBunfig(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.bunfigError === undefined) return [];
  return [
    finding(
      "invalid-bunfig",
      "toolchain",
      "high",
      "bunfig.toml cannot be parsed",
      `bunfig.toml: ${snapshot.bunfigError}`,
      "bun-lint, bun-fmt, and the tmp preload turn on from tables in bunfig.toml. A broken file is not the same as a missing table.",
      "Fix bunfig.toml so it is valid TOML, then rerun `am-i-done doctor`.",
    ),
  ];
}

function missingDependency(snapshot: DoctorSnapshot): DoctorFinding[] {
  const manifest = snapshot.rootManifest;
  if (manifest === undefined || manifest.name === "am-i-done") return [];
  if (allDeps(manifest)["am-i-done"] !== undefined) return [];
  return [
    finding(
      "missing-am-i-done-dependency",
      "toolchain",
      "high",
      "am-i-done is not a dependency",
      "package.json does not list am-i-done in dependencies, devDependencies, or peerDependencies",
      "A checkout without the package cannot run the same gate CI runs, and agents invent a substitute.",
      "bun add -d am-i-done\nbunx am-i-done init --hooks",
    ),
  ];
}

function outdatedPackage(snapshot: DoctorSnapshot): DoctorFinding[] {
  const spec = snapshot.rootManifest === undefined ? undefined : allDeps(snapshot.rootManifest)["am-i-done"];
  if (spec === undefined || !isSemverSpec(spec.trim())) return [];
  if (snapshot.resolvedAmIDone !== undefined) {
    if (!older(snapshot.resolvedAmIDone, snapshot.packageVersion)) return [];
    return [
      outdatedFinding(
        snapshot,
        `resolved am-i-done@${snapshot.resolvedAmIDone} (from node_modules or the lockfile); this package is ${snapshot.packageVersion}`,
      ),
    ];
  }
  if (!rangeBehind(spec, snapshot.packageVersion)) return [];
  return [
    outdatedFinding(
      snapshot,
      `package.json declares am-i-done@${spec}, which cannot resolve to ${snapshot.packageVersion}`,
    ),
  ];
}

/** True when `spec` cannot resolve to `current` and sits entirely below it. */
export function rangeBehind(spec: string, current: string): boolean {
  const trimmed = spec.trim();
  if (!isSemverSpec(trimmed)) return false;
  if (Bun.semver.satisfies(current, trimmed)) return false;
  const clauses = trimmed.split("||").map((clause) => clause.trim());
  if (clauses.some((clause) => clause === "" || clauseLimits(clause) === undefined)) return false;
  return clauses.every((clause) => !clauseReaches(clause, current));
}

function isSemverSpec(spec: string): boolean {
  if (spec === "" || /^(?:workspace|file|link|github|catalog|npm|git\+|https?):/.test(spec)) return false;
  return /[\d*]/.test(spec) || /^(?:latest|x)$/i.test(spec);
}

interface Bound {
  version: string;
  inclusive: boolean;
}

interface Limits {
  lower?: Bound;
  upper?: Bound;
}

/** True when some version at or above `current` can satisfy `clause`. */
function clauseReaches(clause: string, current: string): boolean {
  const limits = clauseLimits(clause);
  if (limits === undefined) return true;
  if (limits.upper === undefined) return true;
  const order = Bun.semver.order(limits.upper.version, current);
  return limits.upper.inclusive ? order >= 0 : order > 0;
}

function clauseLimits(clause: string): Limits | undefined {
  if (/^(?:\*|x|latest)$/i.test(clause)) return {};
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(clause);
  if (hyphen !== null) {
    const lower = partialLower(hyphen[1] ?? "");
    const upper = partialUpper(hyphen[2] ?? "", true);
    if (lower === undefined || upper === undefined) return undefined;
    return { lower: { version: lower, inclusive: true }, upper };
  }
  const limits: Limits = {};
  for (const token of clause.split(/\s+/)) {
    const next = comparatorLimits(token);
    if (next === undefined) return undefined;
    const lower = tighterLower(limits.lower, next.lower);
    const upper = tighterUpper(limits.upper, next.upper);
    if (lower !== undefined) limits.lower = lower;
    if (upper !== undefined) limits.upper = upper;
  }
  return limits;
}

function comparatorLimits(token: string): Limits | undefined {
  const match = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token);
  if (match === null) return undefined;
  const op = match[1] ?? "";
  const raw = match[2] ?? "";
  if (op === "^") {
    const lower = exactOrPartial(raw);
    const upper = caretUpper(raw);
    if (lower === undefined || upper === undefined) return undefined;
    return { lower: { version: lower, inclusive: true }, upper };
  }
  if (op === "~") {
    const lower = exactOrPartial(raw);
    const upper = tildeUpper(raw);
    if (lower === undefined || upper === undefined) return undefined;
    return { lower: { version: lower, inclusive: true }, upper };
  }
  if (op === ">" || op === ">=") {
    const version = partialLower(raw);
    if (version === undefined) return undefined;
    return { lower: { version, inclusive: op === ">=" } };
  }
  if (op === "<" || op === "<=") {
    if (op === "<") {
      const version = partialLower(raw);
      if (version === undefined) return undefined;
      return { upper: { version, inclusive: false } };
    }
    const upper = partialUpper(raw, true);
    if (upper === undefined) return undefined;
    return { upper };
  }
  if (hasWildcard(raw) || partialWidth(raw) < 3) {
    const lower = partialLower(raw);
    const upper = partialUpper(raw, false);
    if (lower === undefined || upper === undefined) return undefined;
    return { lower: { version: lower, inclusive: true }, upper };
  }
  const exact = exactVersion(raw);
  if (exact === undefined) return undefined;
  return { lower: { version: exact, inclusive: true }, upper: { version: exact, inclusive: true } };
}

function caretUpper(raw: string): Bound | undefined {
  const parts = versionParts(raw);
  if (parts === undefined) return undefined;
  if (parts.major > 0 || parts.width === 1) return { version: `${parts.major + 1}.0.0`, inclusive: false };
  if (parts.minor > 0 || parts.width === 2) return { version: `0.${parts.minor + 1}.0`, inclusive: false };
  return { version: `0.0.${parts.patch + 1}`, inclusive: false };
}

function tildeUpper(raw: string): Bound | undefined {
  const parts = versionParts(raw);
  if (parts === undefined) return undefined;
  if (parts.width === 1) return { version: `${parts.major + 1}.0.0`, inclusive: false };
  return { version: `${parts.major}.${parts.minor + 1}.0`, inclusive: false };
}

function partialLower(raw: string): string | undefined {
  const parts = versionParts(raw);
  if (parts === undefined) return undefined;
  return `${parts.major}.${parts.minor}.${parts.patch}${parts.pre === undefined ? "" : `-${parts.pre}`}`;
}

function exactOrPartial(raw: string): string | undefined {
  return exactVersion(raw) ?? partialLower(raw);
}

function partialUpper(raw: string, inclusivePartial: boolean): Bound | undefined {
  const parts = versionParts(raw);
  if (parts === undefined) return undefined;
  if (parts.width >= 3 && !hasWildcard(raw)) {
    const version = `${parts.major}.${parts.minor}.${parts.patch}${parts.pre === undefined ? "" : `-${parts.pre}`}`;
    return { version, inclusive: inclusivePartial };
  }
  if (parts.width <= 1) return { version: `${parts.major + 1}.0.0`, inclusive: false };
  return { version: `${parts.major}.${parts.minor + 1}.0`, inclusive: false };
}

function tighterLower(left: Bound | undefined, right: Bound | undefined): Bound | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const order = Bun.semver.order(left.version, right.version);
  if (order > 0) return left;
  if (order < 0) return right;
  return left.inclusive && right.inclusive ? left : { version: left.version, inclusive: false };
}

function tighterUpper(left: Bound | undefined, right: Bound | undefined): Bound | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const order = Bun.semver.order(left.version, right.version);
  if (order < 0) return left;
  if (order > 0) return right;
  return left.inclusive && right.inclusive ? left : { version: left.version, inclusive: false };
}

function hasWildcard(raw: string): boolean {
  return /(?:^|\.)(?:x|\*)$/i.test(raw) || /(?:x|\*)/i.test(raw);
}

function partialWidth(raw: string): number {
  return versionParts(raw)?.width ?? 0;
}

function exactVersion(raw: string): string | undefined {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(raw) ? raw : undefined;
}

function versionParts(
  raw: string,
): { major: number; minor: number; patch: number; width: number; pre: string | undefined } | undefined {
  const match = /^(\d+|x|\*)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:-([0-9A-Za-z.-]+))?$/i.exec(raw);
  if (match === null) return undefined;
  const cells = [match[1], match[2], match[3]];
  const width = cells.findIndex((cell) => cell === undefined || /^(?:x|\*)$/i.test(cell));
  const used = width === -1 ? 3 : width;
  if (used === 0) return { major: 0, minor: 0, patch: 0, width: 0, pre: undefined };
  return {
    major: Number(cells[0]),
    minor: used > 1 ? Number(cells[1]) : 0,
    patch: used > 2 ? Number(cells[2]) : 0,
    width: used,
    pre: match[4],
  };
}

function outdatedFinding(snapshot: DoctorSnapshot, detected: string): DoctorFinding {
  return finding(
    "outdated-am-i-done",
    "toolchain",
    "medium",
    "am-i-done is behind this release",
    detected,
    "Older copies drift: stages, rules, and defaults that this release already fixed stay broken in the project.",
    `bun add -d am-i-done@${snapshot.packageVersion}\nbun run am-i-done`,
  );
}

function missingScript(snapshot: DoctorSnapshot): DoctorFinding[] {
  const manifest = snapshot.rootManifest;
  if (manifest === undefined) return [];
  if (manifest.scripts?.["am-i-done"] !== undefined) return [];
  return [
    finding(
      "missing-am-i-done-script",
      "toolchain",
      "high",
      "package.json has no am-i-done script",
      'package.json scripts do not include "am-i-done"',
      "A fresh checkout has no node_modules, so the documented command is `bun run am-i-done`, which installs first.",
      'Add `"am-i-done": "bun install --frozen-lockfile --no-summary && am-i-done"` to package.json scripts.',
    ),
  ];
}

function unpinnedBun(snapshot: DoctorSnapshot): DoctorFinding[] {
  const pin = snapshot.rootManifest?.packageManager;
  if (pin !== undefined && /^bun@\d+\.\d+\.\d+/.test(pin)) {
    const version = pin.slice("bun@".length);
    if (!older(version, "1.5.0")) return [];
    return [
      finding(
        "unpinned-bun",
        "toolchain",
        "medium",
        "Bun is pinned below 1.5, so bun lint cannot run",
        `packageManager is ${pin}`,
        "bun lint landed in 1.5. A job still on 1.4.5 skips bun-lint, and warnings that would fail the gate never run.",
        'Set `"packageManager": "bun@1.5.0"` in package.json.',
      ),
    ];
  }
  if (snapshot.rootManifest === undefined) return [];
  return [
    finding(
      "unpinned-bun",
      "toolchain",
      "medium",
      "package.json does not pin Bun",
      pin === undefined ? "package.json has no packageManager" : `packageManager is ${pin}`,
      "The bun-version stage turns on only when packageManager pins bun@x.y.z, so CI and a laptop can silently run different Buns.",
      'Set `"packageManager": "bun@1.5.0"` in package.json.',
    ),
  ];
}

function legacyLinter(snapshot: DoctorSnapshot): DoctorFinding[] {
  const bunFmt = bunfigHas(snapshot.bunfigData, "fmt");
  const found = [
    ...(snapshot.biomeConfig === undefined ? [] : [snapshot.biomeConfig]),
    ...(snapshot.hasEslint ? ["an ESLint config"] : []),
    ...(snapshot.hasPrettier && !bunFmt ? ["Prettier"] : []),
  ];
  if (found.length === 0) return [];
  const migrated = bunfigHas(snapshot.bunfigData, "lint") && bunFmt;
  return [
    finding(
      "legacy-linter",
      "toolchain",
      "medium",
      migrated ? "A legacy linter config is still in the tree" : "Lint or format still runs through a legacy tool",
      found.join(", "),
      "The built-in bun-lint and bun-fmt stages turn on from bunfig.toml. A leftover Biome, ESLint, or Prettier config is a second answer, and CI can pass one while a laptop runs the other.",
      migrated
        ? "Remove the leftover Biome, ESLint, or Prettier config now that bun lint and bun fmt are on."
        : "Add `[lint]` and `[fmt]` to bunfig.toml, point the gate at bun lint and bun fmt, then remove the legacy config once those stages pass.",
    ),
  ];
}

function missingBunLint(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.bunfigError !== undefined) return [];
  if (bunfigHas(snapshot.bunfigData, "lint") || snapshot.biomeConfig !== undefined || snapshot.hasEslint) return [];
  if (snapshot.rootManifest === undefined && snapshot.sourceFileCount === 0) return [];
  return [
    finding(
      "missing-bun-lint",
      "toolchain",
      "medium",
      "bunfig.toml does not enable bun lint",
      snapshot.bunfig === undefined ? "no bunfig.toml" : "bunfig.toml has no [lint] table",
      "The bun-lint stage turns on only where bunfig.toml has [lint], and it fails on warnings. Without it, dead code and unused imports never fail the gate.",
      "[lint]\nmaxWarnings = 0",
    ),
  ];
}

function missingBunFmt(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.bunfigError !== undefined) return [];
  if (bunfigHas(snapshot.bunfigData, "fmt") || snapshot.biomeConfig !== undefined) return [];
  if (snapshot.rootManifest === undefined && snapshot.sourceFileCount === 0) return [];
  return [
    finding(
      "missing-bun-fmt",
      "toolchain",
      "low",
      "bunfig.toml does not enable bun fmt",
      snapshot.bunfig === undefined ? "no bunfig.toml" : "bunfig.toml has no [fmt] table",
      "The bun-fmt stage turns on only where bunfig.toml has [fmt]. Without it, format drift is left to whoever last edited the file.",
      "[fmt]\nprintWidth = 120",
    ),
  ];
}

function missingTsconfig(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.hasTsconfig || snapshot.sourceFileCount === 0) return [];
  const typed = snapshot.files.some(
    (file) =>
      !/(?:^|\/)(?:fixtures|samples|templates)\//.test(file) && /\.(?:ts|tsx|mts|cts)$/.test(file) && !isTestFile(file),
  );
  if (!typed) return [];
  return [
    finding(
      "missing-tsconfig",
      "toolchain",
      "medium",
      "TypeScript sources have no tsconfig.json",
      "the tree has TypeScript files and no tsconfig.json",
      "The typecheck stage turns on only where tsconfig.json exists. Without it, `bun check` never runs.",
      'Add a tsconfig.json with `"strict": true`, then rerun `am-i-done doctor`.',
    ),
  ];
}

function loosenedGate(snapshot: DoctorSnapshot): DoctorFinding[] {
  const config = snapshot.doneConfig;
  if (config === undefined) return [];
  const reasons: string[] = [];
  if (!config.stages.recommended && config.stages.load.length === 0)
    reasons.push("[stages] recommended = false, so built-in stages stay off unless listed in load");
  if (!config.rules.recommended) reasons.push("[rules] recommended = false, so the built-in rules stay off");
  if (config.run.rerun === "pass")
    reasons.push('[run] rerun = "pass", so a flake that passes the second time is treated as a pass');
  if (!config.suppression.require_issue)
    reasons.push("[suppression] require_issue = false, so a waiver need not cite an issue");
  if (reasons.length === 0) return [];
  return [
    finding(
      "loosened-gate",
      "toolchain",
      "medium",
      "done.toml loosens the default gate",
      reasons.join("; "),
      "The defaults exist to make a silent pass hard. Loosening them on day one hides the findings the gate was adopted to catch.",
      "Restore the defaults in done.toml, or keep a skip only with a reason that cites the issue that tracks it.",
    ),
  ];
}

function missingTmpPreload(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.doneToml === undefined || snapshot.testFileCount === 0 || snapshot.bunfigError !== undefined) return [];
  if (bunfigPreloadsTmp(snapshot.bunfigData)) return [];
  return [
    finding(
      "missing-tmp-preload",
      "toolchain",
      "low",
      "Tests do not preload am-i-done/tmp",
      snapshot.bunfig === undefined
        ? "the project has tests and no bunfig.toml preload"
        : "bunfig.toml [test] preload does not include am-i-done/tmp",
      "Temp directories made by hand leak when a spec throws or a run is killed. The preload sweeps leftovers and can fail a run that forgot to dispose one.",
      '[test]\npreload = ["am-i-done/tmp/preload"]',
    ),
  ];
}

function older(left: string, right: string): boolean {
  return Bun.semver.order(left, right) < 0;
}
