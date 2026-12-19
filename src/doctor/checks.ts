import { parseConfig } from "../config.js";
import { allDeps, bunfigHas, bunfigPreloadsTmp, workspaceManifests, workspacePackageCount } from "./inspect.js";
import type { DoctorCheck, DoctorFinding, DoctorSnapshot } from "./types.js";

const WEB = [
  "react",
  "react-dom",
  "next",
  "vue",
  "svelte",
  "express",
  "hono",
  "fastify",
  "koa",
  "@nestjs/core",
  "remix",
  "astro",
  "elysia",
];

const PRACTICE_HOW =
  "Write this practice into CLAUDE.md (or AGENTS.md). docs/bootstrap.md lists the baseline agent workflow.";

/** Built-in checks. Append here to extend doctor; the runner and formatter stay unchanged. */
export const CHECKS: readonly DoctorCheck[] = [
  check("invalid-package-json", "toolchain", invalidPackageJson),
  check("missing-done-toml", "toolchain", missingDoneToml),
  check("invalid-done-toml", "toolchain", invalidDoneToml),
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
  check("missing-hooks", "toolchain", missingHooks),
  check("missing-ci", "ci", missingCi),
  check("ci-without-gate", "ci", ciWithoutGate),
  check("ci-silent-skip", "ci", ciSilentSkip),
  check("missing-agent-instructions", "agents", missingAgentInstructions),
  check("agent-omit-definition-of-done", "agents", omitDefinitionOfDone),
  check(
    "missing-one-pr-per-issue",
    "agents",
    missingPractice(
      "missing-one-pr-per-issue",
      /one (?:pr|pull request) per issue/i,
      "One PR per issue is not written down.",
      "Unrelated work lands on the same PR, and review never sees a finished unit of work.",
    ),
  ),
  check(
    "missing-review-convergence",
    "agents",
    missingPractice(
      "missing-review-convergence",
      /converg/i,
      "Review rounds have no written stopping rule.",
      "Review either loops forever or stops because the last round was quiet, skipping the orchestrator's decision.",
    ),
  ),
  check(
    "missing-review-disposition",
    "agents",
    missingPractice(
      "missing-review-disposition",
      /disposition/i,
      "Review findings have no machine-readable disposition.",
      "A review that lives only in prose is a review the merge path cannot enforce.",
    ),
  ),
  check(
    "missing-bot-comment-triage",
    "agents",
    missingPractice(
      "missing-bot-comment-triage",
      /\bbot\b[\s\S]{0,80}(?:triage|input)|(?:triage|input)[\s\S]{0,80}\bbot\b/i,
      "Bot reviewer comments are not described as input to triage.",
      "Agents either obey bot comments unread or ignore them unread.",
    ),
  ),
  check(
    "missing-adversarial-review",
    "agents",
    missingPractice(
      "missing-adversarial-review",
      /adversarial/i,
      "Shared rules and principles have no adversarial review.",
      "A change to the gate can be confirmed as matching the author's intent while still being easy to game.",
    ),
  ),
  check(
    "missing-completeness-checklist",
    "agents",
    missingPractice(
      "missing-completeness-checklist",
      /checklist|completeness/i,
      "Reviewer briefs have no standing completeness checklist.",
      "Reviewers audit the diff and miss whether the gate passed, tests cover the change, and docs match.",
    ),
  ),
  check("missing-review-skill", "agents", missingReviewSkill),
  check("monorepo-missing-zod-types", "architecture", missingZodTypes),
  check("large-repo-missing-project-rules", "architecture", missingProjectRules),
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
  if (spec === undefined || /^(?:workspace|file|link):/.test(spec)) return [];
  if (snapshot.resolvedAmIDone !== undefined) {
    if (!older(snapshot.resolvedAmIDone, snapshot.packageVersion)) return [];
    return [
      outdatedFinding(
        snapshot,
        `resolved am-i-done@${snapshot.resolvedAmIDone} (from node_modules or the lockfile); this package is ${snapshot.packageVersion}`,
      ),
    ];
  }
  if (!rangeIsBehind(spec, snapshot.packageVersion)) return [];
  return [
    outdatedFinding(
      snapshot,
      `package.json declares am-i-done@${spec}, which cannot resolve to ${snapshot.packageVersion}`,
    ),
  ];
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
  const script = manifest.scripts?.["am-i-done"];
  if (script !== undefined && invokesGate(script, manifest.scripts)) return [];
  return [
    finding(
      "missing-am-i-done-script",
      "toolchain",
      "high",
      "package.json has no am-i-done gate script",
      script === undefined
        ? 'package.json scripts do not include "am-i-done"'
        : `"am-i-done": "${script}" does not invoke the gate`,
      "A fresh checkout has no node_modules, so the documented command is `bun run am-i-done`, which installs first.",
      'Add `"am-i-done": "bun install --frozen-lockfile --silent && am-i-done"` to package.json scripts.',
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
  const typed = snapshot.files.some((file) => /\.(?:ts|tsx|mts|cts)$/.test(file) && !/\.(?:spec|test)\./.test(file));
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
  if (snapshot.doneToml === undefined || snapshot.doneTomlError !== undefined) return [];
  const config = parseConfig(snapshot.doneToml, snapshot.root);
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
  if (snapshot.doneToml === undefined || snapshot.testFileCount === 0) return [];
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

function missingHooks(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.doneToml === undefined) return [];
  if (snapshot.hookFiles.some((file) => hookInvokesGate(file.text, snapshot.rootManifest?.scripts))) return [];
  return [
    finding(
      "missing-hooks",
      "toolchain",
      "low",
      "Git hooks do not run the gate",
      snapshot.hookFiles.length === 0
        ? "no .githooks/pre-commit, .husky hook, or lefthook.yml"
        : `${snapshot.hookFiles.map((file) => file.path).join(", ")} does not invoke am-i-done`,
      "Without a hook, the gate runs only when someone remembers. CI then becomes the first place a failure is seen.",
      "bunx am-i-done init --hooks\n# or add `bun run am-i-done --pre-commit` to the hook manager already in use",
    ),
  ];
}

function missingCi(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.workflows.length > 0) return [];
  if (snapshot.rootManifest === undefined && snapshot.sourceFileCount === 0) return [];
  return [
    finding(
      "missing-ci",
      "ci",
      "high",
      "No GitHub Actions workflow runs the gate",
      "no .github/workflows/*.yml or *.yaml",
      "A gate that runs only on a laptop is a gate a pull request can skip.",
      "Add a workflow that checks out the tree, sets up Bun from package.json, runs `bun install --frozen-lockfile`, then `bun run am-i-done`.",
    ),
  ];
}

function ciWithoutGate(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.workflows.length === 0) return [];
  const scripts = snapshot.rootManifest?.scripts;
  if (
    snapshot.workflows.some((workflow) => workflowRuns(workflow.text).some((command) => invokesGate(command, scripts)))
  )
    return [];
  return [
    finding(
      "ci-without-gate",
      "ci",
      "high",
      "CI does not run am-i-done",
      snapshot.workflows.map((workflow) => workflow.path).join(", "),
      "Separate typecheck, lint, and test jobs drift from the gate a person and an agent run. One command in CI is the definition of done.",
      "- run: bun run am-i-done # --ci is implied when CI is set",
    ),
  ];
}

function ciSilentSkip(snapshot: DoctorSnapshot): DoctorFinding[] {
  const hits = snapshot.workflows.flatMap((workflow) => silentSkips(workflow.path, workflow.text));
  if (hits.length === 0) return [];
  return [
    finding(
      "ci-silent-skip",
      "ci",
      "high",
      "A CI job can succeed without doing the work",
      hits.join("; "),
      "A scheduled job that exits 0 when a credential is missing, a check skipped because a secret is unset, or `continue-on-error` on a required job looks green and checks nothing.",
      "Fail the job when it cannot run, or pass `--skip <stage>` so the gate names what it left out. Do not exit 0 on a missing secret.",
    ),
  ];
}

function silentSkips(path: string, text: string): string[] {
  const hits: string[] = [];
  const stripped = text.split("\n").map(stripYamlComment);
  const scheduled = stripped.some((line) => /^\s*schedule\s*:/.test(line) || /^\s*-\s*cron\s*:/.test(line));
  for (const [index, code] of stripped.entries()) {
    if (/continue-on-error:\s*true/.test(code)) hits.push(`${path}:${index + 1} continue-on-error: true`);
    if (/\|\|\s*true\b/.test(code)) hits.push(`${path}:${index + 1} || true`);
    if (scheduled && /if:.*secrets\./.test(code))
      hits.push(`${path}:${index + 1} scheduled job conditioned on a secret`);
    if (/if\s+\[\[?\s+-z\s+/.test(code)) {
      const window: string[] = [];
      for (const line of stripped.slice(index, index + 6)) {
        window.push(line);
        if (/^\s*fi\b/.test(line)) break;
      }
      if (window.some((line) => /\bexit\s+0\b/.test(line)))
        hits.push(`${path}:${index + 1} exits 0 when a credential is empty`);
    }
  }
  return hits;
}

function missingAgentInstructions(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (hasAgentInstructions(snapshot)) return [];
  if (snapshot.rootManifest === undefined && snapshot.sourceFileCount === 0) return [];
  return [
    finding(
      "missing-agent-instructions",
      "agents",
      "high",
      "No written agent instructions",
      "no CLAUDE.md, AGENTS.md, .claude/*.md, skills/, or copilot instructions",
      "When agents write much of the code, an unwritten workflow is a different workflow on every run.",
      "Add CLAUDE.md with the definition of done (`bun run am-i-done`) and the review workflow in docs/bootstrap.md.",
    ),
  ];
}

function omitDefinitionOfDone(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (!hasAgentInstructions(snapshot)) return [];
  if (/am-i-done|definition of done/i.test(agentCorpus(snapshot))) return [];
  return [
    finding(
      "agent-omit-definition-of-done",
      "agents",
      "high",
      "Agent instructions do not name the definition of done",
      agentPaths(snapshot),
      "An agent that is not told the one command will invent a shorter one, or stop when the tests it happened to run pass.",
      "Add to CLAUDE.md: `bun run am-i-done` is the definition of done: run it before saying work is finished, and before every commit.",
    ),
  ];
}

function missingPractice(
  id: string,
  pattern: RegExp,
  title: string,
  why: string,
): (snapshot: DoctorSnapshot) => DoctorFinding[] {
  return (snapshot) => {
    if (!hasAgentInstructions(snapshot)) return [];
    if (pattern.test(agentCorpus(snapshot))) return [];
    return [finding(id, "agents", "medium", title, agentPaths(snapshot), why, PRACTICE_HOW)];
  };
}

function missingReviewSkill(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (!hasAgentInstructions(snapshot)) return [];
  const skill = snapshot.reviewFiles.find((file) => /disposition|CHANGES_REQUESTED|\bPASS\b/.test(file.text));
  if (skill !== undefined) return [];
  return [
    finding(
      "missing-review-skill",
      "agents",
      "medium",
      "No review skill records a machine-readable disposition",
      snapshot.reviewFiles.length === 0
        ? "no scripts/review-pr, .claude/skills, or skills/ review file"
        : snapshot.reviewFiles.map((file) => file.path).join(", "),
      "A written workflow still needs a skill or script reviewers load, so every review ends in a disposition a merge checker can read.",
      "Add a review skill (or a script such as a pull-request review command) whose report ends with PASS or CHANGES_REQUESTED, and whose findings are accept, reject, or defer.",
    ),
  ];
}

function missingZodTypes(snapshot: DoctorSnapshot): DoctorFinding[] {
  const packages = workspacePackageCount(snapshot);
  if (packages < 2) return [];
  const web = webDependencies(snapshot);
  if (web.length === 0) return [];
  if (snapshot.sharedZodTypes) return [];
  return [
    finding(
      "monorepo-missing-zod-types",
      "architecture",
      "medium",
      "The composite web service has no shared Zod types package",
      `${packages} workspace packages; web or service dependencies: ${web.join(", ")}; no shared Zod schema module`,
      "A TypeScript interface is gone at runtime. At every I/O boundary the value arrives as data the compiler never saw, and the usual repair is `as any`.",
      "Add a leaf `types` package that depends on Zod and on no other package of yours. Export schemas and `z.infer` types from it, and parse at the boundary.",
    ),
  ];
}

function missingProjectRules(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.hasProjectRules) return [];
  const packages = workspacePackageCount(snapshot);
  if (packages < 3 && snapshot.sourceFileCount < 200) return [];
  return [
    finding(
      "large-repo-missing-project-rules",
      "architecture",
      "medium",
      "A large project has no project-local rules",
      `${snapshot.sourceFileCount} source files, ${packages} workspace packages, no scripts/rules/*.rule.ts`,
      "The built-in rules catch general mistakes. Layering, ownership, and config drift are the project's own shape, which no general linter knows.",
      "Copy a sample rule into scripts/rules/, write the fixture from a real mistake, and keep `[rules] recommended = true`.",
    ),
  ];
}

function hasAgentInstructions(snapshot: DoctorSnapshot): boolean {
  return snapshot.agentFiles.length > 0;
}

function agentCorpus(snapshot: DoctorSnapshot): string {
  return snapshot.agentFiles.map((file) => `${file.path}\n${file.text}`).join("\n");
}

function agentPaths(snapshot: DoctorSnapshot): string {
  return snapshot.agentFiles.map((file) => file.path).join(", ");
}

function webDependencies(snapshot: DoctorSnapshot): string[] {
  const names = new Set<string>();
  const manifests = [snapshot.rootManifest, ...workspaceManifests(snapshot.manifests, snapshot.rootManifest)];
  for (const manifest of manifests) {
    if (manifest === undefined) continue;
    for (const name of WEB) if (name in allDeps(manifest)) names.add(name);
  }
  return [...names].sort();
}

/** True when `command` runs the gate, not doctor, init, or an echo of the name. */
export function invokesGate(
  command: string,
  scripts: Record<string, string> | undefined,
  seen: Set<string> = new Set(),
): boolean {
  for (const segment of command.split(/\n|&&|\|\||;/)) {
    const part = segment.trim().replace(/^['"]|['"]$/g, "");
    if (part === "" || /^(?:echo|printf)\b/.test(part)) continue;
    if (/(?:^|\/)am-i-done\.ts\b/.test(part)) return true;
    const direct = /^(?:bunx\s+|bun\s+x\s+)?am-i-done(?:\s+(\S+))?/.exec(part);
    if (direct !== null) {
      const sub = direct[1];
      if (sub === undefined || sub.startsWith("-")) return true;
      continue;
    }
    const run = /^bun\s+run\s+(\S+)/.exec(part);
    if (run === null) continue;
    const name = run[1] ?? "";
    if (name === "am-i-done") return true;
    if (scripts === undefined || seen.has(name)) continue;
    const nested = scripts[name];
    if (nested === undefined) continue;
    seen.add(name);
    if (invokesGate(nested, scripts, seen)) return true;
  }
  return false;
}

function hookInvokesGate(text: string, scripts: Record<string, string> | undefined): boolean {
  return text
    .split("\n")
    .map((line) => line.replace(/#.*$/, "").trim())
    .some((line) => line !== "" && invokesGate(line, scripts));
}

function workflowRuns(text: string): string[] {
  const lines = text.split("\n");
  const runs: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = stripYamlComment(lines[i] ?? "");
    const match = /^\s*(?:-\s+)?run:\s*(.*)$/.exec(line);
    if (match === null) continue;
    const value = (match[1] ?? "").trim();
    if (value === "|" || value === ">" || value === "|-" || value === ">-") {
      const block: string[] = [];
      const indent = (lines[i] ?? "").match(/^\s*/)?.[0].length ?? 0;
      for (i += 1; i < lines.length; i++) {
        const next = lines[i] ?? "";
        if (next.trim() === "") {
          block.push("");
          continue;
        }
        const nextIndent = next.match(/^\s*/)?.[0].length ?? 0;
        if (nextIndent <= indent) {
          i -= 1;
          break;
        }
        block.push(stripYamlComment(next).trim());
      }
      runs.push(block.join("\n"));
    } else if (value !== "") {
      runs.push(value.replace(/^['"]|['"]$/g, ""));
    }
  }
  return runs;
}

function stripYamlComment(line: string): string {
  return line.replace(/(?:^|\s)#.*$/, "");
}

function older(left: string, right: string): boolean {
  const compared = compareVer(left, right);
  return compared !== undefined && compared < 0;
}

function compareVer(left: string, right: string): number | undefined {
  const a = parseVer(left);
  const b = parseVer(right);
  if (a === undefined || b === undefined) return undefined;
  for (let i = 0; i < 3; i++) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

function parseVer(text: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** True when `spec` cannot resolve to `current` because the range sits entirely below it. */
export function rangeIsBehind(spec: string, current: string): boolean {
  if (rangeCanSatisfy(spec, current)) return false;
  const lower = /(\d+\.\d+\.\d+)/.exec(spec)?.[1];
  return lower !== undefined && older(lower, current);
}

/** Whether `spec` can resolve to `current`. Unparsed specs are treated as able, to avoid a false outdated finding. */
export function rangeCanSatisfy(spec: string, current: string): boolean {
  const cur = parseVer(current);
  if (cur === undefined) return true;
  if (spec.trim() === "") return true;
  const trimmed = spec.trim().replace(/^v/, "");
  if (trimmed === "*" || trimmed === "latest" || trimmed === "x" || trimmed === "") return true;
  const parts = trimmed.split(/\s+/);
  return parts.every((part) => comparatorSatisfies(part, cur));
}

function comparatorSatisfies(part: string, current: [number, number, number]): boolean {
  const match = /^(<=|>=|<|>|\^|~|=)?\s*v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/.exec(part);
  if (match === null) return true;
  const op = match[1] ?? "=";
  const major = Number(match[2]);
  const minor = match[3] === undefined || match[3] === "x" || match[3] === "*" ? 0 : Number(match[3]);
  const patch = match[4] === undefined || match[4] === "x" || match[4] === "*" ? 0 : Number(match[4]);
  const base: [number, number, number] = [major, minor, patch];
  const compared = compareTuple(current, base);
  if (op === ">") return compared > 0;
  if (op === ">=") return compared >= 0;
  if (op === "<") return compared < 0;
  if (op === "<=") return compared <= 0;
  if (op === "^") return compared >= 0 && compareTuple(current, caretUpper(base)) < 0;
  if (op === "~") return compared >= 0 && compareTuple(current, [major, minor + 1, 0]) < 0;
  if (match[3] === undefined || match[3] === "x" || match[3] === "*") return current[0] === major;
  if (match[4] === undefined || match[4] === "x" || match[4] === "*")
    return current[0] === major && current[1] === minor;
  return compared === 0;
}

function caretUpper(base: [number, number, number]): [number, number, number] {
  if (base[0] > 0) return [base[0] + 1, 0, 0];
  if (base[1] > 0) return [0, base[1] + 1, 0];
  return [0, 0, base[2] + 1];
}

function compareTuple(left: [number, number, number], right: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}
