import { parseConfig } from "../config.js";
import { allDeps, bunfigHas, workspacePackageCount } from "./inspect.js";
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

const AGENT_BASELINE = `Write the workflow in CLAUDE.md (or AGENTS.md), and keep a review skill that records a machine-readable disposition:

- One PR per issue. Work outside the issue belongs in a new issue.
- Review until findings converge; when they stop converging, the orchestrator decides.
- Each finding is accept, reject, or defer, in a form a merge checker can read.
- Bot reviewer comments are input: reproduce, decide, reply.
- A change to a shared rule or the gate gets an adversarial review.
- Every reviewer brief carries a standing completeness checklist.`;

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
      AGENT_BASELINE,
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
      AGENT_BASELINE,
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
      AGENT_BASELINE,
    ),
  ),
  check(
    "missing-bot-comment-triage",
    "agents",
    missingPractice(
      "missing-bot-comment-triage",
      /bot[\s\S]{0,80}(?:triage|input)|(?:triage|input)[\s\S]{0,80}bot/i,
      "Bot reviewer comments are not described as input to triage.",
      "Agents either obey bot comments unread or ignore them unread.",
      AGENT_BASELINE,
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
      AGENT_BASELINE,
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
      AGENT_BASELINE,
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
  if (spec === undefined) return [];
  const installed = versionOf(spec);
  if (installed === undefined || !older(installed, snapshot.packageVersion)) return [];
  return [
    finding(
      "outdated-am-i-done",
      "toolchain",
      "medium",
      "am-i-done is behind this release",
      `package.json depends on am-i-done@${spec}; this package is ${snapshot.packageVersion}`,
      "Older copies drift: stages, rules, and defaults that this release already fixed stay broken in the project.",
      `bun add -d am-i-done@${snapshot.packageVersion}\nbun run am-i-done`,
    ),
  ];
}

function missingScript(snapshot: DoctorSnapshot): DoctorFinding[] {
  const manifest = snapshot.rootManifest;
  if (manifest === undefined) return [];
  const script = manifest.scripts?.["am-i-done"];
  if (script !== undefined && script.includes("am-i-done")) return [];
  return [
    finding(
      "missing-am-i-done-script",
      "toolchain",
      "high",
      "package.json has no am-i-done script",
      script === undefined
        ? 'package.json scripts do not include "am-i-done"'
        : `"am-i-done": "${script}" does not run am-i-done`,
      "A fresh checkout has no node_modules, so the documented command is `bun run am-i-done`, which installs first.",
      'Add `"am-i-done": "bun install --frozen-lockfile --silent && am-i-done"` to package.json scripts.',
    ),
  ];
}

function unpinnedBun(snapshot: DoctorSnapshot): DoctorFinding[] {
  const pin = snapshot.rootManifest?.packageManager;
  if (pin !== undefined && /^bun@\d+\.\d+\.\d+/.test(pin)) {
    const version = pin.slice("bun@".length);
    if (older(version, "1.5.0") && !bunfigHas(snapshot.bunfig, "lint")) {
      return [
        finding(
          "unpinned-bun",
          "toolchain",
          "medium",
          "Bun is pinned below 1.5, so bun lint cannot run",
          `packageManager is ${pin}`,
          "bun lint landed in 1.5. A job still on 1.4.5 skips bun-lint, and warnings that would fail the gate never run.",
          'Set `"packageManager": "bun@1.5.0"` and add `[lint]` and `[fmt]` to bunfig.toml.',
        ),
      ];
    }
    return [];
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
  const bunFmt = bunfigHas(snapshot.bunfig, "fmt");
  const found = [
    ...(snapshot.hasBiome ? ["biome.json"] : []),
    ...(snapshot.hasEslint ? ["an ESLint config"] : []),
    ...(snapshot.hasPrettier && !bunFmt ? ["Prettier"] : []),
  ];
  if (found.length === 0) return [];
  const migrated = bunfigHas(snapshot.bunfig, "lint") && bunFmt;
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
  if (bunfigHas(snapshot.bunfig, "lint") || snapshot.hasBiome || snapshot.hasEslint) return [];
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
  if (bunfigHas(snapshot.bunfig, "fmt") || snapshot.hasBiome) return [];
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
  if (snapshot.bunfig !== undefined && /am-i-done\/tmp|tmp-preload/.test(snapshot.bunfig)) return [];
  return [
    finding(
      "missing-tmp-preload",
      "toolchain",
      "low",
      "Tests do not preload am-i-done/tmp",
      snapshot.bunfig === undefined
        ? "the project has tests and no bunfig.toml preload"
        : "bunfig.toml does not preload am-i-done/tmp/preload",
      "Temp directories made by hand leak when a spec throws or a run is killed. The preload sweeps leftovers and can fail a run that forgot to dispose one.",
      '[test]\npreload = ["am-i-done/tmp/preload"]',
    ),
  ];
}

function missingHooks(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (snapshot.doneToml === undefined || snapshot.hasHooks) return [];
  return [
    finding(
      "missing-hooks",
      "toolchain",
      "low",
      "Git hooks do not run the gate",
      "no .githooks/pre-commit, .husky hook, or lefthook.yml",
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
  if (snapshot.workflows.some((workflow) => /\bam-i-done\b/.test(workflow.text))) return [];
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
  const scheduled = /^\s*schedule\s*:/m.test(text) || /^\s*-\s*cron\s*:/m.test(text);
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    const code = line.replace(/#.*$/, "");
    if (/continue-on-error:\s*true/.test(code)) hits.push(`${path}:${index + 1} continue-on-error: true`);
    if (/\|\|\s*true\b/.test(code)) hits.push(`${path}:${index + 1} || true`);
    if (scheduled && /if:.*secrets\./.test(code))
      hits.push(`${path}:${index + 1} scheduled job conditioned on a secret`);
    if (/if\s+\[\s+-z\s+"\$\{?[A-Z0-9_]+\}?"\s+\]/.test(code)) {
      const window = lines.slice(index, index + 4).join("\n");
      if (/\bexit\s+0\b/.test(window)) hits.push(`${path}:${index + 1} exits 0 when a credential is empty`);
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
      "no CLAUDE.md, AGENTS.md, .claude/, or skills/",
      "When agents write much of the code, an unwritten workflow is a different workflow on every run.",
      `Add CLAUDE.md with the definition of done (\`bun run am-i-done\`) and the review workflow:\n\n${AGENT_BASELINE}`,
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
  how: string,
): (snapshot: DoctorSnapshot) => DoctorFinding[] {
  return (snapshot) => {
    if (!hasAgentInstructions(snapshot)) return [];
    if (pattern.test(agentCorpus(snapshot))) return [];
    return [finding(id, "agents", "medium", title, agentPaths(snapshot), why, how)];
  };
}

function missingReviewSkill(snapshot: DoctorSnapshot): DoctorFinding[] {
  if (!hasAgentInstructions(snapshot)) return [];
  const skill = snapshot.agentFiles.find(
    (file) => /review/i.test(file.path) && /disposition|CHANGES_REQUESTED|\bPASS\b/.test(file.text),
  );
  if (skill !== undefined) return [];
  return [
    finding(
      "missing-review-skill",
      "agents",
      "medium",
      "No review skill records a machine-readable disposition",
      agentPaths(snapshot),
      "A written workflow still needs a skill or script reviewers load, so every review ends in a disposition a merge checker can read.",
      "Add a review skill (or a script such as a pull-request review command) whose report ends with PASS or CHANGES_REQUESTED, and whose findings are accept, reject, or defer.",
    ),
  ];
}

function missingZodTypes(snapshot: DoctorSnapshot): DoctorFinding[] {
  const packages = workspacePackageCount(snapshot);
  if (packages < 2) return [];
  if (!isCompositeWeb(snapshot, packages)) return [];
  if (hasSharedZodTypes(snapshot)) return [];
  return [
    finding(
      "monorepo-missing-zod-types",
      "architecture",
      "medium",
      "The composite web service has no shared Zod types package",
      `${packages} workspace packages; web or service dependencies are present; no leaf types package of Zod schemas`,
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

function isCompositeWeb(snapshot: DoctorSnapshot, packages: number): boolean {
  if (packages >= 3) return true;
  return snapshot.manifests.some((manifest) => WEB.some((name) => name in allDeps(manifest)));
}

function hasSharedZodTypes(snapshot: DoctorSnapshot): boolean {
  const typesPackage = snapshot.manifests.find(
    (manifest) =>
      manifest.path !== "package.json" &&
      (manifest.name === "types" ||
        manifest.name?.endsWith("/types") === true ||
        /(?:^|\/)types\/package\.json$/.test(manifest.path)),
  );
  if (typesPackage !== undefined && "zod" in allDeps(typesPackage)) return true;
  return (
    snapshot.files.some((file) => file === "src/types.ts" || file === "src/types/index.ts") &&
    snapshot.manifests.some((manifest) => "zod" in allDeps(manifest))
  );
}

function versionOf(spec: string): string | undefined {
  const match = /(\d+\.\d+\.\d+)/.exec(spec);
  return match?.[1];
}

function older(left: string, right: string): boolean {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const l = a[i] ?? 0;
    const r = b[i] ?? 0;
    if (l !== r) return l < r;
  }
  return false;
}
