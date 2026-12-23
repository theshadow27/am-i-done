import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { CONFIG_FILE } from "../config.js";
import type { Io } from "./am-i-done.js";

export const TEMPLATES = join(import.meta.dir, "..", "..", "templates");

/**
 * The package.json scripts. `bun install` comes first so a fresh checkout (or a fresh worktree),
 * which has no node_modules and so no `am-i-done` binary, can still run the gate; when nothing
 * changed it returns in a few milliseconds.
 * `--no-summary`, not `--silent`: `--silent` also hides why a stale lockfile failed.
 */
export const SCRIPTS = {
  "am-i-done": "bun install --frozen-lockfile --no-summary && am-i-done",
  "doing-it-wrong": "doing-it-wrong",
};

/** The agent skill: where the package keeps it, and where `--skill` puts it. */
export const SKILL = "skills/am-i-done-doctor/SKILL.md";

export const USAGE = `Usage: am-i-done init [--hooks] [--review-gate] [--skill]

Sets up the current directory: done.toml, an example rule and its fixtures, the stages folder,
the package.json scripts, and .gitignore. Never overwrites a file that exists.

  --hooks         Also install git hooks (pre-commit, pre-push) in .githooks/ and point git at them
  --review-gate   Also install the workflow that sets the review-status commit status on pull requests
  --skill         Also install the am-i-done-doctor agent skill in .claude/skills/`;

const REVIEW_WORKFLOW = ".github/workflows/review-status.yml";

/** `am-i-done init`. Returns the exit code. */
export async function init(argv: string[], io: Io): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      hooks: { type: "boolean" },
      "review-gate": { type: "boolean" },
      skill: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    io.console.info(USAGE);
    return 0;
  }
  const root = io.cwd;
  const report: string[] = [];
  const place = (template: string, target: string, mode?: number) => {
    const path = join(root, target);
    if (existsSync(path)) return void report.push(`  kept     ${target}`);
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(join(TEMPLATES, template), path);
    if (mode !== undefined) chmodSync(path, mode);
    report.push(`  created  ${target}`);
  };

  place("done.toml", CONFIG_FILE);
  place("rules/todo-cites-issue.rule.ts", "scripts/rules/todo-cites-issue.rule.ts");
  place(
    "rules/fixtures/todo-cites-issue__untracked.ts.fixture",
    "scripts/rules/fixtures/todo-cites-issue__untracked.ts.fixture",
  );
  place(
    "rules/fixtures/todo-cites-issue__tracked.ts.fixture",
    "scripts/rules/fixtures/todo-cites-issue__tracked.ts.fixture",
  );
  place("stages.md", "scripts/stages/README.md");
  report.push(...addScripts(root), ...ignoreOutDir(root));
  if (values.hooks) {
    place("hooks/pre-commit", ".githooks/pre-commit", 0o755);
    place("hooks/pre-push", ".githooks/pre-push", 0o755);
    report.push(setHooksPath(root));
  }
  if (values["review-gate"]) {
    const workflow = join(root, REVIEW_WORKFLOW);
    const kept = existsSync(workflow);
    place("workflows/review-status.yml", REVIEW_WORKFLOW);
    const branch = kept ? undefined : defaultBranch(root);
    if (branch === undefined)
      report.push("  to do    put your default branch under push: branches in review-status.yml, if it is not main");
    else if (branch !== "main")
      writeFileSync(
        workflow,
        readFileSync(workflow, "utf8").replace("branches: [main]", () => `branches: [${JSON.stringify(branch)}]`),
      );
    report.push(
      "  to do    name the required checks in done.toml: [review] checks = [...]",
      "  to do    put your CI workflow's name under workflow_run in review-status.yml",
      "  to do    once it is on the default branch, require the review-status status there, and nowhere else",
    );
  }
  if (values.skill) place(SKILL, `.claude/${SKILL}`);

  io.console.info(
    ["am-i-done init:", ...report, "", "Next: bun run am-i-done --list, then bun run am-i-done"].join("\n"),
  );
  return 0;
}

/** What the remote's default branch was when this was cloned. Only a clone knows: there is no local setting for it. */
function defaultBranch(root: string): string | undefined {
  const head = Bun.spawnSync(["git", "symbolic-ref", "refs/remotes/origin/HEAD"], { cwd: root, stderr: "ignore" });
  return /^refs\/remotes\/origin\/(.+)$/.exec(head.stdout.toString().trim())?.[1];
}

/**
 * Point git at `.githooks`, unless it already points somewhere else: husky, lefthook or a hand-made
 * directory own the hooks then, and the gate's line belongs in theirs.
 */
function setHooksPath(root: string): string {
  const git = (...args: string[]) => Bun.spawnSync(["git", "config", ...args], { cwd: root, stderr: "pipe" });
  const current = git("core.hooksPath").stdout.toString().trim();
  if (current !== "" && current !== ".githooks")
    return `  kept     git config core.hooksPath ${current}: add \`bun run am-i-done --pre-commit\` to its pre-commit`;
  return git("core.hooksPath", ".githooks").exitCode === 0
    ? "  set      git config core.hooksPath .githooks"
    : "  failed   git config core.hooksPath (not a git repository?)";
}

/** Add the scripts package.json lacks; never replace one it has. The file keeps its indentation. */
function addScripts(root: string): string[] {
  const path = join(root, "package.json");
  if (!existsSync(path)) return ["  skipped  package.json scripts (no package.json)"];
  const text = readFileSync(path, "utf8");
  const pkg = JSON.parse(text) as { scripts?: Record<string, string> };
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? "  ";
  const scripts = { ...pkg.scripts };
  const added = Object.entries(SCRIPTS).filter(([name]) => scripts[name] === undefined);
  for (const [name, command] of added) scripts[name] = command;
  if (added.length > 0) writeFileSync(path, `${JSON.stringify({ ...pkg, scripts }, null, indent)}\n`);
  return Object.keys(SCRIPTS).map((name) =>
    added.some(([n]) => n === name)
      ? `  added    package.json script "${name}"`
      : `  kept     package.json script "${name}"`,
  );
}

function ignoreOutDir(root: string): string[] {
  const path = join(root, ".gitignore");
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (text.split("\n").some((line) => line.trim() === ".am-i-done/"))
    return ["  kept     .gitignore entry .am-i-done/"];
  writeFileSync(path, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}.am-i-done/\n`);
  return ["  added    .gitignore entry .am-i-done/"];
}
