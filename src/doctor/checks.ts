import { SCRIPTS } from "../cli/init.js";
import { isRecord, record } from "./inspect.js";
import type { DoctorAdvice, DoctorCheck, DoctorSnapshot } from "./types.js";
import { workflowsWithoutGate } from "./workflows.js";

/**
 * Built-in checks. To add one, write a function from the snapshot to advice and list it here; the
 * runner adds the id and category, and the formatter needs no change. A check speaks only on
 * evidence that is structured and unambiguous: a false finding costs more than a missing one.
 */
export const CHECKS: readonly DoctorCheck[] = [
  { id: "missing-package-json", category: "toolchain", run: missingPackageJson },
  { id: "invalid-package-json", category: "toolchain", run: invalidPackageJson },
  { id: "missing-done-toml", category: "toolchain", run: missingDoneToml },
  { id: "invalid-done-toml", category: "toolchain", run: invalidDoneToml },
  { id: "missing-bunfig", category: "toolchain", run: missingBunfig },
  { id: "invalid-bunfig", category: "toolchain", run: invalidBunfig },
  { id: "missing-am-i-done-dependency", category: "toolchain", run: missingDependency },
  { id: "outdated-am-i-done", category: "toolchain", run: outdatedPackage },
  { id: "missing-am-i-done-script", category: "toolchain", run: missingScript },
  { id: "unpinned-bun", category: "toolchain", run: unpinnedBun },
  { id: "legacy-linter", category: "toolchain", run: legacyLinter },
  { id: "missing-bun-lint", category: "toolchain", run: missingBunLint },
  { id: "missing-bun-fmt", category: "toolchain", run: missingBunFmt },
  { id: "missing-tsconfig", category: "toolchain", run: missingTsconfig },
  { id: "loosened-gate", category: "toolchain", run: loosenedGate },
  { id: "ci-without-gate", category: "ci", run: ciWithoutGate },
  { id: "missing-tmp-preload", category: "tests", run: missingTmpPreload },
  { id: "missing-agent-instructions", category: "agents", run: missingAgentInstructions },
];

/** The first Bun with `bun lint`. */
const LINT_BUN = "1.5.0";
const BIOME = /^biome\.jsonc?$/;
const ESLINT = /^(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.[a-z]+)?)$/;
const PRETTIER = /^(?:prettier\.config\.[cm]?[jt]s|\.prettierrc(?:\.[a-z0-9]+)?)$/;
const TSCONFIG = /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/;
const TYPESCRIPT = /\.(?:[cm]?ts|tsx)$/;
/** Where the common agents look for a project's instructions, in any directory. */
const AGENT_INSTRUCTIONS =
  /(?:^|\/)(?:CLAUDE\.md|AGENTS\.md|GEMINI\.md|\.cursorrules|\.cursor\/rules\/.+|\.windsurfrules|\.clinerules(?:\/.+)?|\.github\/copilot-instructions\.md)$/i;

const EXACT = /^[=v\s]*(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)\s*$/;
/** One comparator of a semver range, or an operator standing alone. */
const COMPARATOR = /^(?:[<>=~^]+|-|[<>=~^]*v?(?:\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}(?:[-+][0-9A-Za-z.+-]+)?)$/;

function older(left: string, right: string): boolean {
  try {
    return Bun.semver.order(left, right) < 0;
  } catch {
    // Bun throws on some malformed versions. One it cannot order is no evidence of an old one.
    return false;
  }
}

function missingPackageJson({ packageJson }: DoctorSnapshot): DoctorAdvice | undefined {
  if (packageJson.state !== "missing") return undefined;
  return {
    priority: "high",
    title: "The project has no package.json",
    detected: "no package.json at the root",
    why: "The gate is a dependency and a script in package.json, and the Bun version is pinned there. Without it there is nothing to install or run.",
    how: "bun init\nbun add -d am-i-done\nbunx am-i-done init",
  };
}

function invalidPackageJson({ packageJson }: DoctorSnapshot): DoctorAdvice | undefined {
  if (packageJson.state !== "invalid") return undefined;
  return {
    priority: "high",
    title: "package.json cannot be parsed",
    detected: `package.json: ${packageJson.error}`,
    why: "Doctor and the gate both read package.json for scripts, the Bun pin, and dependencies.",
    how: "Fix package.json so it is a valid JSON object, then rerun `am-i-done doctor`.",
  };
}

function missingDoneToml({ doneToml }: DoctorSnapshot): DoctorAdvice | undefined {
  if (doneToml.state !== "missing") return undefined;
  return {
    priority: "high",
    title: "The project has no done.toml",
    detected: "no done.toml at the root",
    why: "Without done.toml the gate runs on defaults, rooted at whatever directory it is started in. init writes it, with the scripts, an example rule, and the ignore entry the rest of the setup expects.",
    how: "bunx am-i-done init\nbun run am-i-done",
  };
}

function invalidDoneToml({ doneToml }: DoctorSnapshot): DoctorAdvice | undefined {
  if (doneToml.state !== "invalid") return undefined;
  return {
    priority: "high",
    title: "done.toml is invalid",
    detected: doneToml.error,
    why: "An invalid done.toml fails the gate before any stage runs.",
    how: "Fix the keys named above in done.toml.",
  };
}

function missingBunfig({ bunfig }: DoctorSnapshot): DoctorAdvice | undefined {
  if (bunfig.state !== "missing") return undefined;
  return {
    priority: "medium",
    title: "The project has no bunfig.toml",
    detected: "no bunfig.toml at the root",
    why: "The bun-lint and bun-fmt stages turn on from its [lint] and [fmt] tables, and the temp-file sweep from its [test] preload. Without the file, all three stay off.",
    how: 'Create bunfig.toml:\n[lint]\nmaxWarnings = 0\n[fmt]\nprintWidth = 120\n[test]\npreload = ["am-i-done/tmp/preload"]',
  };
}

function invalidBunfig({ bunfig }: DoctorSnapshot): DoctorAdvice | undefined {
  if (bunfig.state !== "invalid") return undefined;
  return {
    priority: "high",
    title: "bunfig.toml cannot be parsed",
    detected: `bunfig.toml: ${bunfig.error}`,
    why: "bun-lint, bun-fmt, and the temp-file preload turn on from tables in bunfig.toml.",
    how: "Fix bunfig.toml so it is valid TOML, then rerun `am-i-done doctor`.",
  };
}

function missingDependency({ packageJson }: DoctorSnapshot): DoctorAdvice | undefined {
  if (packageJson.state !== "parsed" || packageJson.data.name === "am-i-done") return undefined;
  if (packageJson.data.dependencies.has("am-i-done")) return undefined;
  return {
    priority: "high",
    title: "am-i-done is not a dependency",
    detected: "no dependency table in package.json lists am-i-done",
    why: "A checkout without the package cannot run the same gate CI runs, and agents invent a substitute.",
    how: "bun add -d am-i-done\nbunx am-i-done init --hooks",
  };
}

/**
 * Compares exact versions only. Whether a range is "behind" is a guess about what it will resolve
 * to; what it did resolve to is in node_modules and bun.lock.
 */
function outdatedPackage(snapshot: DoctorSnapshot): DoctorAdvice | undefined {
  if (snapshot.packageJson.state !== "parsed") return undefined;
  const { dependencies, overrides } = snapshot.packageJson.data;
  const override = dependencies.has("am-i-done") ? overrides.get("am-i-done") : undefined;
  // An override replaces what the dependency tables ask for, so they no longer say what is used.
  const specs = override ?? dependencies.get("am-i-done") ?? [];
  // A catalog, workspace, tag, alias, git or URL spec picks its version somewhere else, on purpose.
  if (specs.length === 0 || !specs.every(isRange)) return undefined;
  const found: [string, string | undefined][] = [
    ["installed", snapshot.installedVersion],
    ["locked in bun.lock", snapshot.lockedVersion],
    ...specs.map((spec): [string, string | undefined] => ["pinned in package.json", EXACT.exec(spec)?.[1]]),
  ];
  const behind = found.flatMap(([where, version]) =>
    version !== undefined && older(version, snapshot.packageVersion) ? [`${version} is ${where}`] : [],
  );
  if (behind.length === 0) return undefined;
  return {
    priority: "medium",
    title: "am-i-done is behind this release",
    detected: `${behind.join(", ")}; this is ${snapshot.packageVersion}`,
    why: "An older copy keeps the false positives and missed findings that later releases fixed.",
    how: `${
      override === undefined
        ? `bun add -d am-i-done@${snapshot.packageVersion}`
        : `Set the am-i-done override in package.json to ${snapshot.packageVersion}, then: bun install`
    }\nbun run am-i-done`,
  };
}

/** A semver range or version from the registry, judged by its grammar: anything else is not one. */
function isRange(spec: string): boolean {
  return spec
    .trim()
    .split(/\s*\|\|\s*|\s+/)
    .every((part) => COMPARATOR.test(part));
}

function missingScript({ packageJson }: DoctorSnapshot): DoctorAdvice | undefined {
  if (packageJson.state !== "parsed" || packageJson.data.scripts.has("am-i-done")) return undefined;
  return {
    priority: "high",
    title: "package.json has no am-i-done script",
    detected: 'package.json scripts do not include "am-i-done"',
    why: "A fresh checkout has no node_modules, so the documented command is `bun run am-i-done`, which installs first.",
    how: `Add to package.json scripts: "am-i-done": ${JSON.stringify(SCRIPTS["am-i-done"])}`,
  };
}

function unpinnedBun({ packageJson }: DoctorSnapshot): DoctorAdvice | undefined {
  if (packageJson.state !== "parsed") return undefined;
  const pin = packageJson.data.packageManager;
  const how = `Set "packageManager": "bun@${LINT_BUN}" (or newer) in package.json.`;
  const version = /^bun@(\d+\.\d+\.\d+.*)$/.exec(pin ?? "")?.[1];
  if (version === undefined)
    return {
      priority: "medium",
      title: "package.json does not pin Bun",
      detected: pin === undefined ? "package.json has no packageManager" : `packageManager is ${pin}`,
      why: "The bun-version stage turns on only when packageManager pins bun@x.y.z, so CI and a laptop can silently run different Buns.",
      how,
    };
  if (!older(version, LINT_BUN)) return undefined;
  return {
    priority: "medium",
    title: `Bun is pinned below ${LINT_BUN}, which has no bun lint`,
    detected: `packageManager is ${pin}`,
    why: `bun lint arrived in ${LINT_BUN}, so the bun-lint stage cannot run on the pinned Bun.`,
    how,
  };
}

function legacyLinter({ files, bunfig }: DoctorSnapshot): DoctorAdvice | undefined {
  const lint = hasTable(bunfig, "lint");
  const fmt = hasTable(bunfig, "fmt");
  // bun fmt leaves some file types alone, so Prettier beside it may be deliberate.
  const found = files.filter((file) => BIOME.test(file) || ESLINT.test(file) || (PRETTIER.test(file) && !fmt));
  if (found.length === 0) return undefined;
  const migrated = lint && fmt;
  return {
    priority: "medium",
    title: migrated ? "A legacy linter config is still in the tree" : "Lint or format still runs through a legacy tool",
    detected: found.join(", "),
    why: "The bun-lint and bun-fmt stages turn on from bunfig.toml. A second linter or formatter is a second answer, and CI can pass one while a laptop runs the other.",
    how: migrated
      ? "Remove the leftover config now that bun lint and bun fmt are on."
      : "Add [lint] and [fmt] to bunfig.toml, then remove the legacy config once those stages pass.",
  };
}

function missingBunLint({ bunfig, files, sourceFiles }: DoctorSnapshot): DoctorAdvice | undefined {
  if (bunfig.state !== "parsed" || hasTable(bunfig, "lint") || sourceFiles.length === 0) return undefined;
  if (files.some((file) => BIOME.test(file) || ESLINT.test(file))) return undefined;
  return {
    priority: "medium",
    title: "bunfig.toml does not enable bun lint",
    detected: "bunfig.toml has no [lint] table",
    why: "The bun-lint stage turns on only where bunfig.toml has [lint], and it fails on warnings. Without it, dead code and unused imports never fail the gate.",
    how: "Add to bunfig.toml:\n[lint]\nmaxWarnings = 0",
  };
}

function missingBunFmt({ bunfig, files, sourceFiles }: DoctorSnapshot): DoctorAdvice | undefined {
  if (bunfig.state !== "parsed" || hasTable(bunfig, "fmt") || sourceFiles.length === 0) return undefined;
  if (files.some((file) => BIOME.test(file) || PRETTIER.test(file))) return undefined;
  return {
    priority: "low",
    title: "bunfig.toml does not enable bun fmt",
    detected: "bunfig.toml has no [fmt] table",
    why: "The bun-fmt stage turns on only where bunfig.toml has [fmt]. Without it, format drift is left to whoever last edited the file.",
    how: "Add to bunfig.toml:\n[fmt]\nprintWidth = 120",
  };
}

function missingTsconfig({ files, sourceFiles }: DoctorSnapshot): DoctorAdvice | undefined {
  // A workspace may keep one per package and typecheck with a stage of its own.
  if (files.some((file) => TSCONFIG.test(file)) || !sourceFiles.some((file) => TYPESCRIPT.test(file))) return undefined;
  return {
    priority: "medium",
    title: "TypeScript sources have no tsconfig.json",
    detected: "the tree has TypeScript files and no tsconfig.json",
    why: "The typecheck stage turns on only where tsconfig.json exists. Without it, `bun check` never runs.",
    how: 'Add a tsconfig.json with "strict": true, then run `bun run am-i-done`.',
  };
}

function loosenedGate({ doneToml }: DoctorSnapshot): DoctorAdvice | undefined {
  if (doneToml.state !== "parsed") return undefined;
  const { stages, rules, run, suppression } = doneToml.data;
  const loosened = [
    ...(!stages.recommended && stages.load.length === 0
      ? ["[stages] recommended = false with no load list, so no built-in stage runs"]
      : []),
    ...(rules.recommended ? [] : ["[rules] recommended = false, so no built-in rule runs"]),
    ...(run.rerun === "pass" ? ['[run] rerun = "pass", so a failure that does not repeat passes'] : []),
    ...(suppression.require_issue ? [] : ["[suppression] require_issue = false, so a waiver need not cite an issue"]),
  ];
  if (loosened.length === 0) return undefined;
  return {
    priority: "medium",
    title: "done.toml loosens the default gate",
    detected: loosened.join("; "),
    why: "The defaults exist to make a silent pass hard. Loosening them hides the findings the gate was adopted to catch.",
    how: "Restore the default, or write down why beside the setting. To leave out one stage or rule, use a skip entry with a reason that cites an issue.",
  };
}

function ciWithoutGate(snapshot: DoctorSnapshot): DoctorAdvice | undefined {
  const paths = workflowsWithoutGate(snapshot);
  if (paths.length === 0) return undefined;
  return {
    priority: "high",
    title: "CI does not run the gate",
    detected: `no step in .github/workflows runs am-i-done; these run on a change: ${paths.join(", ")}`,
    why: "A gate that runs only on a laptop is optional. A change nobody ran it on merges with a green check.",
    how: "Add to the job that checks a pull request, after oven-sh/setup-bun:\n- run: bun run am-i-done",
  };
}

function missingTmpPreload({ doneToml, testFiles, bunfig }: DoctorSnapshot): DoctorAdvice | undefined {
  if (doneToml.state === "missing" || testFiles.length === 0 || bunfig.state !== "parsed") return undefined;
  const preload = [record(bunfig.data["test"])["preload"] ?? []].flat();
  // A local setup file may import the preload itself, so any of those is enough to say nothing.
  const local = /^[./]|\.[cm]?[jt]sx?$/;
  if (preload.some((entry) => entry === "am-i-done/tmp/preload" || local.test(String(entry)))) return undefined;
  return {
    priority: "low",
    title: "Tests do not preload am-i-done/tmp",
    detected: "bunfig.toml [test] preload does not include am-i-done/tmp/preload",
    why: "Temp directories made by hand leak when a spec throws or a run is killed. The preload sweeps leftovers and can fail a run that forgot to dispose one.",
    how: 'Add to bunfig.toml:\n[test]\npreload = ["am-i-done/tmp/preload"]',
  };
}

function missingAgentInstructions({ files }: DoctorSnapshot): DoctorAdvice | undefined {
  if (files.some((file) => AGENT_INSTRUCTIONS.test(file))) return undefined;
  return {
    priority: "low",
    title: "The project has no agent instructions",
    detected: "no CLAUDE.md, AGENTS.md, or other agent instruction file",
    why: "An agent that is not told what done means decides for itself, and stops before the gate has run.",
    how: "Add an AGENTS.md (or CLAUDE.md) that says work is done when `bun run am-i-done` passes, and how a change is reviewed and merged.",
  };
}

function hasTable(bunfig: DoctorSnapshot["bunfig"], name: "lint" | "fmt"): boolean {
  return bunfig.state === "parsed" && isRecord(bunfig.data[name]);
}
