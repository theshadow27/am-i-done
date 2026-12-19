import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir, tmpFile } from "../tmp.js";
import { CHECKS, invokesGate, rangeBehind } from "./checks.js";
import { formatHuman, formatJson } from "./format.js";
import {
  bunfigHas,
  bunfigPreloadsTmp,
  inspect,
  lockfileVersion,
  parseBunfig,
  targetRoot,
  workspacePackageCount,
} from "./inspect.js";
import { runDoctor, sortFindings } from "./run.js";
import type { DoctorCheck, DoctorFinding } from "./types.js";

const VERSION = (
  JSON.parse(await Bun.file(join(import.meta.dir, "..", "..", "package.json")).text()) as { version: string }
).version;

function writeTree(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function ids(root: string): string[] {
  return runDoctor(root).findings.map((finding) => finding.id);
}

const AGENT_DOC = `# Agent instructions

\`bun run am-i-done\` is the definition of done.

- One PR per issue.
- Review until findings converge; when they stop converging, the orchestrator decides.
- Each finding gets a machine-readable disposition: accept, reject, or defer.
- Bot reviewer comments are input: triage them.
- Shared rules get an adversarial review.
- Every reviewer brief carries a standing completeness checklist.
`;

const REVIEW_SKILL = `Review a pull request. The report ends with a machine-readable disposition: PASS or CHANGES_REQUESTED.
`;

function wellConfigured(): Record<string, string> {
  return {
    "package.json": JSON.stringify({
      name: "example-cli",
      packageManager: "bun@1.5.0",
      scripts: { "am-i-done": "bun install --frozen-lockfile --silent && am-i-done" },
      devDependencies: { "am-i-done": VERSION },
    }),
    "done.toml": "[stages]\nrecommended = true\n[rules]\nrecommended = true\n",
    "bunfig.toml": '[lint]\nmaxWarnings = 0\n[fmt]\nprintWidth = 120\n[test]\npreload = ["am-i-done/tmp/preload"]\n',
    "tsconfig.json": "{}\n",
    "src/index.ts": "export const n = 1;\n",
    "src/index.spec.ts": 'import { expect, it } from "bun:test";\nit("n", () => expect(1).toBe(1));\n',
    "scripts/rules/no-todo.rule.ts":
      'export default { id: "no-todo", type: "pattern", category: "conventions", pattern: /TODO/g, scold: "No.", guidance: ["Do it."] };\n',
    ".github/workflows/ci.yml": "name: ci\non: [push]\njobs:\n  gate:\n    steps:\n      - run: bun run am-i-done\n",
    "CLAUDE.md": AGENT_DOC,
    "skills/review.md": REVIEW_SKILL,
    ".githooks/pre-commit": "bun run am-i-done --pre-commit\n",
  };
}

describe("targetRoot", () => {
  it("uses a given directory, walks up to done.toml, and refuses a missing path or a file", () => {
    using dir = tmpDir();
    writeTree(dir.path, { "done.toml": "", "src/a.ts": "export {};\n" });
    expect(targetRoot(join(dir.path, "src"), undefined)).toBe(dir.path);
    expect(targetRoot(dir.path, ".")).toBe(dir.path);
    using file = tmpFile("not-a-dir");
    writeFileSync(file.path, "x");
    expect(() => targetRoot(dir.path, file.path)).toThrow("is not a directory");
    expect(() => targetRoot(dir.path, join(dir.path, "missing"))).toThrow("cannot read");
  });
});

describe("inspect", () => {
  it("reads manifests, workflows, agent files, and ignores a nested package.json that is not an object", () => {
    using dir = tmpDir();
    writeTree(dir.path, {
      "package.json": JSON.stringify({
        name: "root",
        workspaces: ["packages/a"],
        scripts: { format: "prettier --write ." },
        dependencies: { prettier: "3.0.0", react: "19.0.0" },
        devDependencies: { "am-i-done": "^0.1.0" },
        peerDependencies: { zod: "4.0.0" },
      }),
      "packages/a/package.json": JSON.stringify({ name: "a" }),
      "packages/b/package.json": "[]\n",
      "fixtures/pkg/package.json": JSON.stringify({ name: "fixture" }),
      "biome.jsonc": "{}\n",
      "eslint.config.js": "export default [];\n",
      ".prettierrc": "{}\n",
      "bunfig.toml": "# [lint]\nfmt.printWidth = 100\n",
      ".github/workflows/ci.yaml": "on: push\n",
      "CLAUDE.md": "hello\n",
      ".claude/skills/review.md": "review\n",
      ".claude/settings.json": "{}\n",
      "src/reviews.ts": "export const header = 'Content-Disposition';\n",
      "docs/review-notes.md": "checklist\n",
      "src/a.ts": "export {};\n",
      "src/a.spec.ts": "export {};\n",
    });
    const snapshot = inspect(dir.path);
    expect(snapshot.rootManifest?.name).toBe("root");
    expect(snapshot.manifests.map((manifest) => manifest.path).sort()).toEqual([
      "fixtures/pkg/package.json",
      "package.json",
      "packages/a/package.json",
    ]);
    expect(snapshot.biomeConfig).toBe("biome.jsonc");
    expect(snapshot.hasEslint).toBe(true);
    expect(snapshot.hasPrettier).toBe(true);
    expect(snapshot.workflows).toHaveLength(1);
    expect(snapshot.agentFiles.map((file) => file.path).sort()).toEqual([".claude/skills/review.md", "CLAUDE.md"]);
    expect(snapshot.reviewFiles.map((file) => file.path)).toEqual([".claude/skills/review.md"]);
    expect(snapshot.sourceFileCount).toBe(3);
    expect(snapshot.testFileCount).toBe(1);
    expect(workspacePackageCount(snapshot)).toBe(1);
    expect(bunfigHas(snapshot.bunfigData, "lint")).toBe(false);
    expect(bunfigHas(snapshot.bunfigData, "fmt")).toBe(true);
    expect(bunfigHas(undefined, "fmt")).toBe(false);
  });

  it("records parse errors, workspace globs, resolved versions, and bunfig preloads", () => {
    using dir = tmpDir();
    writeTree(dir.path, { "package.json": "{", "done.toml": "[run\n" });
    const broken = inspect(dir.path);
    expect(broken.packageJsonError).toBeDefined();
    expect(broken.doneTomlError).toMatch(/not valid TOML/);

    using shaped = tmpDir();
    writeTree(shaped.path, {
      "package.json": JSON.stringify({ name: "w", workspaces: { packages: ["packages/*", "apps/*"] } }),
    });
    expect(workspacePackageCount(inspect(shaped.path))).toBe(0);

    using members = tmpDir();
    writeTree(members.path, {
      "package.json": JSON.stringify({ workspaces: ["packages/*", "!packages/skip"] }),
      "packages/a/package.json": JSON.stringify({ name: "a" }),
      "packages/skip/package.json": JSON.stringify({ name: "skip" }),
    });
    expect(workspacePackageCount(inspect(members.path))).toBe(1);

    using emptyWorkspaces = tmpDir();
    writeTree(emptyWorkspaces.path, { "package.json": JSON.stringify({ workspaces: { packages: "nope" } }) });
    expect(workspacePackageCount(inspect(emptyWorkspaces.path))).toBe(0);

    using notObject = tmpDir();
    writeTree(notObject.path, { "package.json": "[]\n" });
    expect(inspect(notObject.path).packageJsonError).toBe("package.json is not an object");

    using resolved = tmpDir();
    writeTree(resolved.path, {
      "package.json": JSON.stringify({ name: "p" }),
      "node_modules/am-i-done/package.json": JSON.stringify({ version: "0.1.0" }),
    });
    expect(inspect(resolved.path).resolvedAmIDone).toBe("0.1.0");

    using brokenInstall = tmpDir();
    writeTree(brokenInstall.path, {
      "package.json": JSON.stringify({ name: "p" }),
      "node_modules/am-i-done/package.json": "{",
      "bun.lock": `{
  "packages": {
    "@example/am-i-done": ["@example/am-i-done@0.1.0"],
    "am-i-done": ["am-i-done@0.2.0", "", {}, ""]
  }
}
`,
    });
    expect(inspect(brokenInstall.path).resolvedAmIDone).toBe("0.2.0");

    expect(parseBunfig("[[[").error).toBeDefined();
    expect(parseBunfig(undefined).data).toBeUndefined();
    expect(bunfigPreloadsTmp(parseBunfig('[test]\npreload = "am-i-done/tmp/preload"\n').data)).toBe(true);
    expect(bunfigPreloadsTmp(parseBunfig("# preload = ['am-i-done/tmp/preload']\n[test]\n").data)).toBe(false);
    expect(bunfigPreloadsTmp(parseBunfig('[test]\npreload = ["am-i-done/tmp"]\n').data)).toBe(false);
    expect(bunfigPreloadsTmp(parseBunfig('[test]\npreload = ["./unrelated-tmp-preload-helper.ts"]\n').data)).toBe(
      false,
    );
    expect(bunfigPreloadsTmp(undefined)).toBe(false);
    expect(bunfigHas(parseBunfig("lint = false\n").data, "lint")).toBe(false);
    expect(lockfileVersion("not json")).toBeUndefined();
    expect(lockfileVersion('{"packages":{"@example/am-i-done":["@example/am-i-done@0.1.0"]}}')).toBeUndefined();
    expect(lockfileVersion('{"packages":{"am-i-done":["am-i-done@0.4.0-beta.1"]}}')).toBe("0.4.0-beta.1");
  });
});

describe("runDoctor", () => {
  it("runs a caller-supplied check without changing the formatter", () => {
    using dir = tmpDir();
    writeTree(dir.path, wellConfigured());
    const extra: DoctorCheck = {
      id: "always-note",
      category: "toolchain",
      run: () => [
        {
          id: "always-note",
          category: "toolchain",
          priority: "low",
          title: "note",
          detected: "fixture",
          why: "because",
          how: "do this",
        },
      ],
    };
    const report = runDoctor(dir.path, [...CHECKS, extra]);
    expect(report.checks).toContain("always-note");
    expect(report.findings.map((finding) => finding.id)).toContain("always-note");
    expect(formatHuman(report)).toContain("always-note");
  });

  it("sorts by category, then priority, then id", () => {
    const findings: DoctorFinding[] = [
      { id: "b", category: "ci", priority: "low", title: "b", detected: "", why: "", how: "" },
      { id: "a", category: "toolchain", priority: "medium", title: "a", detected: "", why: "", how: "" },
      { id: "c", category: "toolchain", priority: "high", title: "c", detected: "", why: "", how: "" },
      { id: "d", category: "toolchain", priority: "high", title: "d", detected: "", why: "", how: "" },
    ];
    expect(sortFindings(findings).map((finding) => finding.id)).toEqual(["c", "d", "a", "b"]);
  });
});

describe("format", () => {
  it("prints an empty report, a grouped report, and JSON", () => {
    expect(formatHuman({ root: "/r", findings: [], checks: [] })).toBe("Doctor: no recommendations for /r");
    const handmade = {
      root: "/repo",
      checks: ["demo"],
      findings: [
        {
          id: "demo",
          category: "agents" as const,
          priority: "high" as const,
          title: "Demo",
          detected: "seen",
          why: "because",
          how: "line one\nline two",
        },
      ],
    };
    const text = formatHuman(handmade);
    expect(text).toContain("Agents");
    expect(text).toContain("Detected: seen");
    expect(text).toContain("line two");
    expect(formatJson(handmade)).toContain('"id": "demo"');
    expect(formatJson(handmade).endsWith("\n")).toBe(false);
    const only = handmade.findings[0];
    if (only === undefined) throw new Error("expected a finding");
    expect(formatHuman({ ...handmade, findings: [{ ...only, how: "one line" }] })).toContain("How: one line");
  });
});

describe("archetypes", () => {
  it("recommends setup on a small single-package CLI", () => {
    using dir = tmpDir();
    writeTree(dir.path, {
      "package.json": JSON.stringify({ name: "tiny-cli", bin: { "tiny-cli": "./src/index.ts" } }),
      "src/index.ts": "console.log('hi');\n",
      "src/index.spec.ts": "export {};\n",
      "fixtures/a/package.json": JSON.stringify({ name: "fixture-a" }),
      "examples/b/package.json": JSON.stringify({ name: "example-b" }),
      "templates/c/package.json": JSON.stringify({ name: "template-c" }),
    });
    const found = ids(dir.path);
    expect(found).toContain("missing-done-toml");
    expect(found).toContain("missing-am-i-done-dependency");
    expect(found).toContain("missing-ci");
    expect(found).toContain("missing-agent-instructions");
    expect(found).toContain("missing-bun-lint");
    expect(found).toContain("missing-tsconfig");
    expect(found).not.toContain("monorepo-missing-zod-types");
    expect(found).not.toContain("large-repo-missing-project-rules");
    expect(found).not.toContain("missing-review-skill");
  });

  it("recommends a Zod types package and project rules on a composite web monorepo", () => {
    using dir = tmpDir();
    writeTree(dir.path, {
      "package.json": JSON.stringify({
        name: "example-web",
        private: true,
        packageManager: "bun@1.5.0",
        workspaces: ["packages/*"],
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": VERSION },
      }),
      "packages/api/package.json": JSON.stringify({ name: "api", dependencies: { hono: "4.0.0" } }),
      "packages/web/package.json": JSON.stringify({ name: "web", dependencies: { react: "19.0.0" } }),
      "packages/db/package.json": JSON.stringify({ name: "db" }),
      "packages/api/src/index.ts": "export {};\n",
      "packages/web/src/app.tsx": "export {};\n",
      "done.toml": "",
      "bunfig.toml": '[lint]\n[fmt]\n[test]\npreload = ["am-i-done/tmp/preload"]\n',
      "tsconfig.json": "{}\n",
      "biome.json": "{}\n",
      ".github/workflows/ci.yml": "on: push\njobs:\n  test:\n    steps:\n      - run: bun test\n",
      "CLAUDE.md": "Run the tests.\n",
    });
    const found = ids(dir.path);
    expect(found).toContain("monorepo-missing-zod-types");
    expect(found).toContain("large-repo-missing-project-rules");
    expect(found).toContain("legacy-linter");
    expect(found).toContain("ci-without-gate");
    expect(found).toContain("agent-omit-definition-of-done");
    expect(found).toContain("missing-review-skill");
  });

  it("recommends a written review workflow on an agent-driven repo with CI", () => {
    using dir = tmpDir();
    writeTree(dir.path, {
      ...wellConfigured(),
      "CLAUDE.md": "Run `bun run am-i-done` before you say you are done.\n",
      "skills/review.md": "Look at the diff.\n",
    });
    const found = ids(dir.path);
    expect(found).toContain("missing-one-pr-per-issue");
    expect(found).toContain("missing-review-convergence");
    expect(found).toContain("missing-review-disposition");
    expect(found).toContain("missing-bot-comment-triage");
    expect(found).toContain("missing-adversarial-review");
    expect(found).toContain("missing-completeness-checklist");
    expect(found).toContain("missing-review-skill");
    expect(found).not.toContain("missing-agent-instructions");
    expect(found).not.toContain("ci-without-gate");
  });

  it("reports nothing on a well-configured repository", () => {
    using dir = tmpDir();
    writeTree(dir.path, wellConfigured());
    expect(runDoctor(dir.path).findings).toEqual([]);
  });
});

describe("detector precision", () => {
  it("does not treat product review files or .claude settings as agent instructions", () => {
    using dir = tmpDir();
    const files = wellConfigured();
    delete files["CLAUDE.md"];
    delete files["skills/review.md"];
    writeTree(dir.path, {
      ...files,
      "src/reviews.ts": "export const h = 'Content-Disposition';\nexport const checklist = true;\n",
      "docs/review-notes.md": "disposition checklist bot input\n",
      ".claude/settings.json": '{"disposition":true}\n',
    });
    const found = ids(dir.path);
    expect(found).toContain("missing-agent-instructions");
    expect(found).not.toContain("missing-review-disposition");
  });

  it("does not treat a library monorepo or an empty types module as a shared Zod web service", () => {
    using libs = tmpDir();
    writeTree(libs.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-libs",
        packageManager: "bun@1.5.0",
        workspaces: ["packages/*"],
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": VERSION },
      }),
      "packages/a/package.json": JSON.stringify({ name: "a" }),
      "packages/b/package.json": JSON.stringify({ name: "b" }),
      "packages/c/package.json": JSON.stringify({ name: "c" }),
    });
    expect(ids(libs.path)).not.toContain("monorepo-missing-zod-types");

    using emptyTypes = tmpDir();
    writeTree(emptyTypes.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-web",
        packageManager: "bun@1.5.0",
        workspaces: ["packages/*"],
        scripts: { "am-i-done": "am-i-done" },
        dependencies: { zod: "4.0.0", react: "19.0.0" },
        devDependencies: { "am-i-done": VERSION },
      }),
      "packages/api/package.json": JSON.stringify({ name: "api" }),
      "packages/web/package.json": JSON.stringify({ name: "web" }),
      "src/types.ts": "export {};\n",
    });
    expect(ids(emptyTypes.path)).toContain("monorepo-missing-zod-types");
  });

  it("accepts a types package that imports Zod and defines a schema", () => {
    using dir = tmpDir();
    writeTree(dir.path, {
      "package.json": JSON.stringify({
        name: "example-web",
        packageManager: "bun@1.5.0",
        workspaces: { packages: ["packages/*"] },
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": VERSION },
      }),
      "packages/types/package.json": JSON.stringify({ name: "@example/types", dependencies: { zod: "4.0.0" } }),
      "packages/types/src/index.ts":
        'import { z as schema } from "zod";\nexport const Order = schema.object({ id: schema.string() });\n',
      "packages/api/package.json": JSON.stringify({ name: "api", dependencies: { hono: "4.0.0" } }),
      "packages/web/package.json": JSON.stringify({ name: "web", dependencies: { react: "19.0.0" } }),
      "scripts/rules/layers.rule.ts": "export default {};\n",
      "done.toml": "",
      "bunfig.toml": '[lint]\n[fmt]\n[test]\npreload = ["am-i-done/tmp/preload"]\n',
      "tsconfig.json": "{}\n",
      ".github/workflows/ci.yml": "on: push\njobs:\n  gate:\n    steps:\n      - run: bun run am-i-done\n",
      "CLAUDE.md": AGENT_DOC,
      "skills/review.md": REVIEW_SKILL,
      ".githooks/pre-commit": "bun run am-i-done --pre-commit\n",
      "src/index.spec.ts": "export {};\n",
    });
    expect(ids(dir.path)).not.toContain("monorepo-missing-zod-types");
  });

  it("warns when Bun is below 1.5 even if [lint] is already configured", () => {
    using dir = tmpDir();
    writeTree(dir.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.4.5",
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": VERSION },
      }),
    });
    expect(ids(dir.path)).toContain("unpinned-bun");
  });

  it("does not treat comments, doctor, init, or echo as running the gate", () => {
    using ci = tmpDir();
    writeTree(ci.path, {
      ...wellConfigured(),
      ".github/workflows/ci.yml":
        "name: am-i-done\njobs:\n  gate:\n    name: am-i-done\n    steps:\n      # - run: bun run am-i-done\n      - run: bunx am-i-done doctor\n      - run: am-i-done init\n",
    });
    expect(ids(ci.path)).toContain("ci-without-gate");

    using script = tmpDir();
    writeTree(script.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.5.0",
        scripts: { "am-i-done": "echo am-i-done" },
        devDependencies: { "am-i-done": VERSION },
      }),
    });
    expect(ids(script.path)).toContain("missing-am-i-done-script");
  });

  it("reads a block run step and a nested gate script", () => {
    using dir = tmpDir();
    writeTree(dir.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.5.0",
        scripts: { "am-i-done": "bun run gate", gate: "bun bin/am-i-done.ts" },
        devDependencies: { "am-i-done": VERSION },
      }),
      ".github/workflows/ci.yml":
        "jobs:\n  gate:\n    steps:\n      - run: |\n          bun test\n\n          bun run am-i-done\n      - run: echo done\n",
    });
    expect(ids(dir.path)).not.toContain("ci-without-gate");
    expect(ids(dir.path)).not.toContain("missing-am-i-done-script");
  });

  it("flags a hook that does not invoke the gate, and a commented-out tmp preload", () => {
    using hook = tmpDir();
    writeTree(hook.path, { ...wellConfigured(), ".githooks/pre-commit": "echo lint\n" });
    expect(ids(hook.path)).toContain("missing-hooks");

    using preload = tmpDir();
    writeTree(preload.path, {
      ...wellConfigured(),
      "bunfig.toml": '[lint]\n[fmt]\n# preload = ["am-i-done/tmp/preload"]\n[test]\n',
    });
    expect(ids(preload.path)).toContain("missing-tmp-preload");
  });

  it("does not flag a caret range that can still resolve to this release", () => {
    using compatible = tmpDir();
    writeTree(compatible.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.5.0",
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": `^${VERSION}` },
      }),
    });
    expect(ids(compatible.path)).not.toContain("outdated-am-i-done");

    using resolved = tmpDir();
    writeTree(resolved.path, {
      ...wellConfigured(),
      "node_modules/am-i-done/package.json": JSON.stringify({ version: "0.0.1" }),
    });
    expect(ids(resolved.path)).toContain("outdated-am-i-done");
  });

  it("matches silent-skip forms with [[ and secrets", () => {
    using dir = tmpDir();
    writeTree(dir.path, {
      ...wellConfigured(),
      ".github/workflows/nightly.yml": `on:
  schedule:
    - cron: "0 0 * * *"
jobs:
  scan:
    steps:
      - run: |
          if [[ -z "\${{ secrets.TOKEN }}" ]]; then
            exit 0
          fi
`,
    });
    expect(ids(dir.path)).toContain("ci-silent-skip");
  });

  it("accepts a lefthook gate and ignores unrelated silent-skip patterns", () => {
    using hook = tmpDir();
    const files = wellConfigured();
    delete files[".githooks/pre-commit"];
    writeTree(hook.path, {
      ...files,
      "lefthook.yml": "pre-commit:\n  commands:\n    gate:\n      run: bun run am-i-done --pre-commit\n",
    });
    expect(ids(hook.path)).not.toContain("missing-hooks");

    using idle = tmpDir();
    writeTree(idle.path, {
      ...files,
      "lefthook.yml": "pre-commit:\n  commands:\n    lint:\n      run: echo lint\n",
    });
    expect(ids(idle.path)).toContain("missing-hooks");

    using quiet = tmpDir();
    writeTree(quiet.path, {
      ...wellConfigured(),
      ".github/workflows/ci.yml": `jobs:
  gate:
    steps:
      - run: bun run am-i-done
      - run: |
          if [ -z "$CHANGED" ]; then
            exit 0
          fi
      - run: rm -rf coverage || true
      - run: echo "bun test || true"
`,
    });
    expect(ids(quiet.path)).not.toContain("ci-silent-skip");
  });

  it("does not treat doctor mentions, testing skills, or fixture configs as the real setup", () => {
    using dir = tmpDir();
    writeTree(dir.path, {
      ...wellConfigured(),
      "CLAUDE.md": "Run `am-i-done doctor` when you want advice.\n",
      "skills/review.md": "Look at the diff.\n",
      "skills/testing.md": "PASS the suite.\n",
      "templates/CLAUDE.md": AGENT_DOC,
      "samples/eslint.config.js": "export default [];\n",
    });
    const found = ids(dir.path);
    expect(found).toContain("agent-omit-definition-of-done");
    expect(found).toContain("missing-review-skill");
  });

  it("reports a broken bunfig and ignores a types package whose only Zod use is a spec", () => {
    using broken = tmpDir();
    writeTree(broken.path, { ...wellConfigured(), "bunfig.toml": "[[[\n" });
    const found = ids(broken.path);
    expect(found).toContain("invalid-bunfig");
    expect(found).not.toContain("missing-bun-lint");

    using specOnly = tmpDir();
    writeTree(specOnly.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-web",
        packageManager: "bun@1.5.0",
        workspaces: ["packages/*"],
        scripts: { "am-i-done": "am-i-done" },
        dependencies: { react: "19.0.0" },
        devDependencies: { "am-i-done": VERSION },
      }),
      "packages/api/package.json": JSON.stringify({ name: "api" }),
      "packages/types/package.json": JSON.stringify({ name: "types", dependencies: { zod: "4.0.0" } }),
      "packages/types/src/index.spec.ts":
        'import { z } from "zod";\nexport const Order = z.object({ id: z.string() });\n',
      "packages/web/package.json": JSON.stringify({ name: "web" }),
    });
    expect(ids(specOnly.path)).toContain("monorepo-missing-zod-types");
  });

  it("accepts a nested review skill and rejects tmp-only or bun-test definitions of done", () => {
    using nested = tmpDir();
    const files = wellConfigured();
    delete files["skills/review.md"];
    writeTree(nested.path, {
      ...files,
      ".claude/skills/review/SKILL.md": REVIEW_SKILL,
    });
    expect(ids(nested.path)).not.toContain("missing-review-skill");

    using tmpOnly = tmpDir();
    writeTree(tmpOnly.path, {
      ...wellConfigured(),
      "CLAUDE.md": "Temp files come from `am-i-done/tmp`. The definition of done is bun test.\n",
    });
    expect(ids(tmpOnly.path)).toContain("agent-omit-definition-of-done");
  });

  it("detects a standalone TOKEN skip and ignores a sample-only TypeScript tree", () => {
    using token = tmpDir();
    writeTree(token.path, {
      ...wellConfigured(),
      ".github/workflows/nightly.yml": `jobs:
  scan:
    steps:
      - run: |
          if [ -z "$TOKEN" ]; then
            exit 0
          fi
`,
    });
    expect(ids(token.path)).toContain("ci-silent-skip");

    using sample = tmpDir();
    writeTree(sample.path, {
      "package.json": JSON.stringify({ name: "host", packageManager: "bun@1.5.0" }),
      "samples/demo/package.json": JSON.stringify({ name: "demo", devDependencies: { prettier: "3.0.0" } }),
      "samples/demo/src/index.ts": "export {};\n",
    });
    const found = ids(sample.path);
    expect(found).not.toContain("missing-tsconfig");
    expect(found).not.toContain("legacy-linter");
  });
});

describe("helpers", () => {
  it("recognises gate invocations and compatible ranges", () => {
    expect(invokesGate("bun run am-i-done", undefined)).toBe(true);
    expect(invokesGate("am-i-done --ci", undefined)).toBe(true);
    expect(invokesGate("am-i-done doctor", undefined)).toBe(false);
    expect(invokesGate("echo am-i-done", undefined)).toBe(false);
    expect(invokesGate("bun run gate", { gate: "am-i-done" })).toBe(true);
    expect(invokesGate("bun run am-i-done doctor", undefined)).toBe(false);
    expect(invokesGate("bun run am-i-done init", undefined)).toBe(false);
    expect(invokesGate("bun bin/am-i-done.ts doctor", undefined)).toBe(false);
    expect(invokesGate("bun am-i-done", undefined)).toBe(true);
    expect(invokesGate("bun run --silent am-i-done", undefined)).toBe(true);
    expect(invokesGate("exec bun run am-i-done --pre-commit", undefined)).toBe(true);
    expect(invokesGate("CI=1 bun run am-i-done", undefined)).toBe(true);
    expect(invokesGate("am-i-done-other", undefined)).toBe(false);
    expect(invokesGate("cat bin/am-i-done.ts", undefined)).toBe(false);
    expect(invokesGate("./node_modules/.bin/am-i-done --ci", undefined)).toBe(true);
    expect(invokesGate("bunx am-i-done", undefined)).toBe(true);
    expect(invokesGate('bun run "am-i-done" --ci', undefined)).toBe(true);
    expect(invokesGate("bun run --cwd . am-i-done", undefined)).toBe(true);
    expect(invokesGate("bun run am-i-done", { "am-i-done": "echo skip" })).toBe(false);
    expect(invokesGate("bun run loop", { loop: "bun run loop" })).toBe(false);
    expect(rangeBehind("^0.1.0", VERSION)).toBe(true);
    expect(rangeBehind("9.0.0", VERSION)).toBe(false);
    expect(rangeBehind(`^${VERSION}`, VERSION)).toBe(false);
    expect(rangeBehind(">= 0.1.0", VERSION)).toBe(false);
    expect(rangeBehind(`^0.1.0 || ^${VERSION}`, VERSION)).toBe(false);
    expect(rangeBehind("0.1.x", VERSION)).toBe(true);
    expect(rangeBehind("^0", VERSION)).toBe(false);
    expect(rangeBehind("^9", VERSION)).toBe(false);
    expect(rangeBehind("~9.1", VERSION)).toBe(false);
    expect(rangeBehind(">=1", VERSION)).toBe(false);
    expect(rangeBehind("9.x", VERSION)).toBe(false);
    expect(rangeBehind("catalog:", VERSION)).toBe(false);
    expect(rangeBehind("latest", VERSION)).toBe(false);
    expect(invokesGate("am-i-done --help", undefined)).toBe(false);
    expect(invokesGate("echo 'example && am-i-done'", undefined)).toBe(false);
    expect(invokesGate("echo skip # && am-i-done", undefined)).toBe(false);
    expect(invokesGate("# am-i-done\nbun run am-i-done", undefined)).toBe(true);
    expect(invokesGate("bun am-i-done", { "am-i-done": "echo skip" })).toBe(false);
    expect(invokesGate("bun run constructor", { test: "bun test" })).toBe(false);
  });
});

describe("individual checks", () => {
  it("covers upgrade, pin, loosened gate, silent CI, and types-package hits and misses", () => {
    using outdated = tmpDir();
    writeTree(outdated.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.4.5",
        scripts: { "am-i-done": "echo skip" },
        devDependencies: { "am-i-done": "^0.1.0" },
      }),
      "bunfig.toml": '[fmt]\n[test]\npreload = ["am-i-done/tmp/preload"]\n',
    });
    expect(ids(outdated.path)).toEqual(
      expect.arrayContaining(["outdated-am-i-done", "unpinned-bun", "missing-bun-lint", "missing-am-i-done-script"]),
    );

    using loosened = tmpDir();
    writeTree(loosened.path, {
      ...wellConfigured(),
      "done.toml":
        '[run]\nrerun = "pass"\n[stages]\nrecommended = false\n[rules]\nrecommended = false\n[suppression]\nrequire_issue = false\n',
    });
    expect(ids(loosened.path)).toContain("loosened-gate");

    using silent = tmpDir();
    writeTree(silent.path, {
      ...wellConfigured(),
      ".github/workflows/nightly.yml": `name: nightly
on:
  schedule:
    - cron: "0 0 * * *"
jobs:
  scan:
    if: \${{ secrets.TOKEN != '' }}
    continue-on-error: true
    steps:
      - run: bun test || true
      - run: |
          if [ -z "$TOKEN" ]; then
            exit 0
          fi
`,
    });
    expect(ids(silent.path)).toContain("ci-silent-skip");

    using self = tmpDir();
    writeTree(self.path, {
      "package.json": JSON.stringify({ name: "am-i-done", packageManager: "bun@1.5.0" }),
      "src/index.ts": "export {};\n",
      "tsconfig.json": "{}\n",
    });
    expect(ids(self.path)).not.toContain("missing-am-i-done-dependency");

    using workspaceSpec = tmpDir();
    writeTree(workspaceSpec.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.5.0",
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": "workspace:*" },
      }),
    });
    expect(ids(workspaceSpec.path)).not.toContain("outdated-am-i-done");

    using current = tmpDir();
    writeTree(current.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "npm@10.0.0",
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": VERSION },
      }),
    });
    expect(ids(current.path)).toContain("unpinned-bun");
    expect(ids(current.path)).not.toContain("outdated-am-i-done");

    using newer = tmpDir();
    writeTree(newer.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.5.0",
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": "9.0.0" },
      }),
    });
    expect(ids(newer.path)).not.toContain("outdated-am-i-done");

    using empty = tmpDir();
    expect(ids(empty.path)).toEqual(["missing-done-toml"]);

    using invalid = tmpDir();
    writeTree(invalid.path, {
      "package.json": "{",
      "done.toml": "[[[",
      "src/a.ts": "export {};\n",
      "tsconfig.json": "{}\n",
    });
    expect(ids(invalid.path)).toEqual(expect.arrayContaining(["invalid-package-json", "invalid-done-toml"]));

    using prettier = tmpDir();
    writeTree(prettier.path, {
      ...wellConfigured(),
      "bunfig.toml": '[lint]\n[test]\npreload = ["am-i-done/tmp/preload"]\n',
      ".prettierrc": "{}\n",
    });
    expect(ids(prettier.path)).toContain("legacy-linter");
    expect(ids(prettier.path)).toContain("missing-bun-fmt");

    using noPreload = tmpDir();
    writeTree(noPreload.path, {
      ...wellConfigured(),
      "bunfig.toml": "[lint]\n[fmt]\n",
    });
    expect(ids(noPreload.path)).toContain("missing-tmp-preload");

    using noBunfig = tmpDir();
    const withoutBunfig = wellConfigured();
    delete withoutBunfig["bunfig.toml"];
    writeTree(noBunfig.path, withoutBunfig);
    expect(ids(noBunfig.path)).toContain("missing-tmp-preload");

    using localPreload = tmpDir();
    writeTree(localPreload.path, {
      ...wellConfigured(),
      "bunfig.toml": '[lint]\n[fmt]\n[test]\npreload = ["./src/tmp-preload.ts"]\n',
    });
    expect(ids(localPreload.path)).not.toContain("missing-tmp-preload");

    using noHooks = tmpDir();
    const files = wellConfigured();
    delete files[".githooks/pre-commit"];
    writeTree(noHooks.path, files);
    expect(ids(noHooks.path)).toContain("missing-hooks");

    using loadOnly = tmpDir();
    writeTree(loadOnly.path, {
      ...wellConfigured(),
      "done.toml": '[stages]\nrecommended = false\nload = ["rules"]\n',
    });
    expect(ids(loadOnly.path)).not.toContain("loosened-gate");

    using sharedTypes = tmpDir();
    writeTree(sharedTypes.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-web",
        packageManager: "bun@1.5.0",
        workspaces: ["packages/*"],
        scripts: { "am-i-done": "am-i-done" },
        dependencies: { zod: "4.0.0", react: "19.0.0" },
        devDependencies: { "am-i-done": VERSION },
      }),
      "packages/api/package.json": JSON.stringify({ name: "api" }),
      "packages/web/package.json": JSON.stringify({ name: "web" }),
      "src/types.ts": 'import { z } from "zod";\nexport const Order = z.object({ id: z.string() });\n',
    });
    expect(ids(sharedTypes.path)).not.toContain("monorepo-missing-zod-types");

    using minor = tmpDir();
    writeTree(minor.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.5.0",
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": "0.0.1" },
      }),
    });
    expect(ids(minor.path)).toContain("outdated-am-i-done");
  });
});
