import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { SCRIPTS } from "../cli/init.js";
import { tmpDir } from "../tmp.js";
import { CHECKS } from "./checks.js";
import { formatHuman, formatJson, GUIDE } from "./format.js";
import { inspect, targetRoot } from "./inspect.js";
import { runDoctor, sortFindings } from "./run.js";
import type { DoctorCheck, DoctorFinding } from "./types.js";

type Tree = Record<string, string | undefined>;

const { version: VERSION } = (await Bun.file(join(import.meta.dir, "../../package.json")).json()) as {
  version: string;
};

function writeTree(root: string, files: Tree): void {
  for (const [path, content] of Object.entries(files)) {
    if (content === undefined) continue;
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const manifest = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    name: "example-cli",
    packageManager: "bun@1.5.0",
    scripts: SCRIPTS,
    devDependencies: { "am-i-done": VERSION },
    ...over,
  });

const workflow = (run: string, on = "pull_request"): string =>
  JSON.stringify({ on, jobs: { check: { steps: [{ uses: "actions/checkout@v4" }, { run }] } } });

const CONFIGURED: Tree = {
  "package.json": manifest(),
  "done.toml": "[stages]\nrecommended = true\n",
  "bunfig.toml": '[lint]\nmaxWarnings = 0\n[fmt]\nprintWidth = 120\n[test]\npreload = ["am-i-done/tmp/preload"]\n',
  "tsconfig.json": "{}\n",
  "AGENTS.md": "Done means `bun run am-i-done` passes.\n",
  ".github/workflows/ci.yml": workflow("bun run am-i-done"),
  "src/index.ts": "export const n = 1;\n",
  "src/index.spec.ts": 'import { expect, it } from "bun:test";\nit("n", () => expect(1).toBe(1));\n',
};

/** The findings on `files` laid over a repository that has none. `undefined` removes a file. */
function findings(files: Tree, base: Tree = CONFIGURED): DoctorFinding[] {
  using dir = tmpDir();
  writeTree(dir.path, { ...base, ...files });
  return runDoctor(dir.path).findings;
}

const ids = (files: Tree, base?: Tree): string[] => findings(files, base).map((finding) => finding.id);

describe("targetRoot", () => {
  it("uses a given directory, walks up to done.toml, and refuses a missing path or a file", () => {
    using dir = tmpDir();
    using bare = tmpDir();
    writeTree(dir.path, { "done.toml": "", "src/a.ts": "" });
    expect(targetRoot(join(dir.path, "src"), undefined)).toBe(dir.path);
    expect(targetRoot(dir.path, "src")).toBe(join(dir.path, "src"));
    expect(targetRoot(bare.path, undefined)).toBe(bare.path);
    expect(() => targetRoot(dir.path, "src/a.ts")).toThrow("is not a directory");
    expect(() => targetRoot(dir.path, "missing")).toThrow("cannot read");
  });
});

describe("inspect", () => {
  it("counts the files bun test runs, and no others, as tests", () => {
    using dir = tmpDir();
    const names = ["test", "spec"].flatMap((word) =>
      ["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts"].flatMap((ext) => [`a.${word}.${ext}`, `a_${word}.${ext}`]),
    );
    const others = ["a-test.ts", "a.test.d.ts", "atest.ts", "test.ts"];
    writeTree(
      dir.path,
      Object.fromEntries(
        [...names, ...others, "notes.test.md", "a.spec.json", "a.test.snap"].map((name) => [
          name,
          'import { it } from "bun:test"; it("x", () => {});',
        ]),
      ),
    );
    const snapshot = inspect(dir.path);
    expect([...snapshot.testFiles].sort()).toEqual(names.sort());
    expect([...snapshot.sourceFiles].sort()).toEqual(others.sort());
    // Hold the pattern to Bun itself, so a Bun that changes its mind fails here.
    const run = Bun.spawnSync(["bun", "test"], { cwd: dir.path, stderr: "pipe", stdout: "pipe" });
    expect(run.stderr.toString()).toContain(`across ${names.length} files`);
  });

  it("leaves out fixtures, samples, examples and templates", () => {
    using dir = tmpDir();
    writeTree(dir.path, { "src/a.ts": "", "samples/a.ts": "", "x/fixtures/b.ts": "", "templates/CLAUDE.md": "" });
    expect(inspect(dir.path).files).toEqual(["src/a.ts"]);
  });
});

describe("runDoctor", () => {
  it("runs a caller-supplied check, and gives its advice the check's id and category", () => {
    using dir = tmpDir();
    writeTree(dir.path, CONFIGURED);
    const extra: DoctorCheck = {
      id: "always-note",
      category: "tests",
      run: () => ({ priority: "low", title: "note", detected: "fixture", why: "because", how: "do this" }),
    };
    const report = runDoctor(dir.path, [...CHECKS, extra]);
    expect(report.checks).toContain("always-note");
    expect(report.findings).toEqual([
      {
        id: "always-note",
        category: "tests",
        priority: "low",
        title: "note",
        detected: "fixture",
        why: "because",
        how: "do this",
      },
    ]);
    expect(formatHuman(report)).toContain("always-note");
  });

  it("gives every check an id of its own", () => {
    expect(new Set(CHECKS.map((check) => check.id)).size).toBe(CHECKS.length);
  });

  it("sorts by category, then priority, then id", () => {
    const make = (id: string, category: DoctorFinding["category"], priority: DoctorFinding["priority"]) => ({
      ...{ id, category, priority },
      ...{ title: "", detected: "", why: "", how: "" },
    });
    const sorted = sortFindings([
      make("b", "ci", "low"),
      make("a", "toolchain", "medium"),
      make("d", "toolchain", "high"),
      make("c", "toolchain", "high"),
    ]);
    expect(sorted.map((finding) => finding.id)).toEqual(["c", "d", "a", "b"]);
  });
});

describe("format", () => {
  it("prints an empty report, a grouped report, and JSON", () => {
    const empty = formatHuman({ root: "/r", findings: [], checks: [] });
    expect(empty).toContain("Doctor: no recommendations for /r");
    expect(empty).toContain(GUIDE);
    const report = {
      root: "/repo",
      checks: ["demo"],
      findings: [
        {
          ...{ id: "demo", category: "agents" as const, priority: "high" as const, title: "Demo" },
          ...{ detected: "seen", why: "because", how: "line one\nline two" },
        },
      ],
    };
    const text = formatHuman(report);
    expect(text).toContain("Agents");
    expect(text).not.toContain("Toolchain");
    expect(text).toContain("Detected: seen");
    expect(text).toContain("    How: line one\n         line two");
    expect(text).toContain(GUIDE);
    expect(JSON.parse(formatJson(report))).toEqual(report);
  });
});

describe("archetypes", () => {
  it("reports nothing on a well-configured repository", () => {
    expect(findings({})).toEqual([]);
  });

  it("names every missing file in an empty directory", () => {
    expect(ids({}, {})).toEqual([
      "missing-done-toml",
      "missing-package-json",
      "missing-bunfig",
      "missing-agent-instructions",
    ]);
  });

  it("recommends setup on a small single-package CLI", () => {
    const tree = { "package.json": JSON.stringify({ name: "tiny-cli" }), "src/index.ts": "", "src/index.spec.ts": "" };
    expect(ids({}, tree)).toEqual([
      "missing-am-i-done-dependency",
      "missing-am-i-done-script",
      "missing-done-toml",
      "missing-bunfig",
      "missing-tsconfig",
      "unpinned-bun",
      "missing-agent-instructions",
    ]);
  });

  it("finds only the CI gap in a workspace with a tsconfig per package", () => {
    const tree = {
      "package.json": manifest({ workspaces: ["packages/*"] }),
      "tsconfig.json": undefined,
      "packages/api/package.json": JSON.stringify({ name: "@example/api" }),
      "packages/api/tsconfig.json": "{}",
      "packages/api/index.ts": "",
      ".github/workflows/ci.yml": workflow("bun test"),
    };
    expect(ids(tree)).toEqual(["ci-without-gate"]);
  });

  it("points an agent-driven repository with no written workflow at the guide", () => {
    using dir = tmpDir();
    writeTree(dir.path, { ...CONFIGURED, "AGENTS.md": undefined });
    const report = runDoctor(dir.path);
    expect(report.findings.map((finding) => finding.id)).toEqual(["missing-agent-instructions"]);
    expect(formatHuman(report)).toContain("docs/bootstrap.md");
  });
});

describe("package.json, done.toml and bunfig.toml", () => {
  it("reports a missing or broken package.json, and nothing that depends on it", () => {
    expect(ids({ "package.json": undefined })).toEqual(["missing-package-json"]);
    expect(ids({ "package.json": "{" })).toEqual(["invalid-package-json"]);
    expect(findings({ "package.json": "[]" })[0]?.detected).toBe("package.json: not an object");
  });

  it("reports a broken done.toml with the reason", () => {
    const [finding, ...rest] = findings({ "done.toml": "[run\n" });
    expect(rest).toEqual([]);
    expect(finding?.id).toBe("invalid-done-toml");
    expect(finding?.detected).toContain("not valid TOML");
  });

  it("reports a missing bunfig.toml once, whatever else is configured", () => {
    expect(ids({ "bunfig.toml": undefined })).toEqual(["missing-bunfig"]);
    expect(ids({ "bunfig.toml": undefined, "biome.json": "{}", "src/index.spec.ts": undefined })).toContain(
      "missing-bunfig",
    );
  });

  it("reports a broken bunfig.toml, not the tables it might have", () => {
    expect(ids({ "bunfig.toml": "[[[\n" })).toEqual(["invalid-bunfig"]);
  });

  it("reports a directory in place of a config file, and still finishes the scan", () => {
    const tree = { "package.json": undefined, "done.toml": undefined, "bunfig.toml": undefined };
    expect(ids({ ...tree, "package.json/x": "", "done.toml/x": "", "bunfig.toml/x": "" })).toEqual([
      "invalid-bunfig",
      "invalid-done-toml",
      "invalid-package-json",
    ]);
  });
});

describe("the am-i-done dependency", () => {
  it("must be listed, in any table, except in am-i-done itself", () => {
    expect(ids({ "package.json": manifest({ devDependencies: {} }) })).toEqual(["missing-am-i-done-dependency"]);
    expect(ids({ "package.json": manifest({ devDependencies: 1 }) })).toEqual(["missing-am-i-done-dependency"]);
    expect(ids({ "package.json": manifest({ name: "am-i-done", devDependencies: {} }) })).toEqual([]);
    const optional = manifest({ devDependencies: {}, optionalDependencies: { "am-i-done": VERSION } });
    expect(ids({ "package.json": optional })).toEqual([]);
  });

  const declared = (spec: string): Tree => ({ "package.json": manifest({ devDependencies: { "am-i-done": spec } }) });
  const installed = (version: string): Tree => ({
    "node_modules/am-i-done/package.json": JSON.stringify({ version }),
  });
  const locked = (id: string): Tree => ({
    "bun.lock": `{\n  "packages": {\n    "am-i-done": ["${id}", "", {}],\n  },\n}`,
  });

  it("is behind when an exact pin, prereleases included, is below this release", () => {
    for (const pin of ["0.1.0", "=0.1.0", "v0.1.0", " 0.1.0 ", "0.4.0-beta.1", `${VERSION}-beta.1`])
      expect(ids(declared(pin))).toEqual(["outdated-am-i-done"]);
    for (const pin of [VERSION, "9.0.0", "9.0.0-beta.1", `${VERSION}+build.1`]) expect(ids(declared(pin))).toEqual([]);
  });

  it("is never behind on the strength of a range alone", () => {
    for (const range of ["^0.1.0", "~0.1", "0.1.x", "<0.2.0", "0.1.0 - 0.2.0", "^0.1.0 || ^9.0.0", ">= 0.1.0", "*"])
      expect(ids(declared(range))).toEqual([]);
  });

  it("is behind when a range has an older version installed or locked", () => {
    for (const range of ["^0.1.0", "0.1.x", "0.1.0 - 0.2.0", "^0.1.0||^9.0.0", ">= 0.1.0", "*"]) {
      expect(ids({ ...declared(range), ...installed("0.1.0") })).toEqual(["outdated-am-i-done"]);
      expect(ids({ ...declared(range), ...locked("am-i-done@0.1.0") })).toEqual(["outdated-am-i-done"]);
    }
    const [finding] = findings({ ...declared("^0.1.0"), ...installed("0.1.1"), ...locked("am-i-done@0.1.2-rc.1") });
    expect(finding?.detected).toBe(`0.1.1 is installed, 0.1.2-rc.1 is locked in bun.lock; this is ${VERSION}`);
    expect(ids({ ...declared("^0.1.0"), ...installed(VERSION), ...locked(`am-i-done@${VERSION}`) })).toEqual([]);
  });

  it("is never behind when its version is chosen somewhere else", () => {
    const old = { ...installed("0.1.0"), ...locked("am-i-done@0.1.0") };
    for (const spec of [
      ...["catalog:", "catalog:dev", "workspace:*", "workspace:0.1.0", "latest", "next", "", "npm:am-i-done@0.1.0"],
      ...["github:example/am-i-done#v0.1.0", "example/am-i-done", "git+https://example.com/am-i-done.git#0.1.0"],
      ...["https://example.com/am-i-done-0.1.0.tgz", "file:../am-i-done", "link:am-i-done"],
    ])
      expect(ids({ ...declared(spec), ...old })).toEqual([]);
    const overridden = manifest({
      devDependencies: { "am-i-done": "^0.1.0" },
      overrides: { "am-i-done": "github:example/am-i-done", other: { nested: "1.0.0" } },
    });
    expect(ids({ "package.json": overridden, ...old })).toEqual([]);
  });

  it("judges an override, not the spec it replaces", () => {
    const over = (spec: string, table: string, version: string): Tree => ({
      "package.json": manifest({ devDependencies: { "am-i-done": spec }, [table]: { "am-i-done": version } }),
    });
    for (const table of ["overrides", "resolutions"]) {
      const current = { ...installed(VERSION), ...locked(`am-i-done@${VERSION}`) };
      expect(ids({ ...over("0.1.0", table, VERSION), ...current })).toEqual([]);
      const [finding] = findings(over(VERSION, table, "0.1.0"));
      expect(finding?.id).toBe("outdated-am-i-done");
      expect(finding?.how).toContain("override");
    }
  });

  it("skips a version Bun cannot order, and a path that is a directory", () => {
    expect(ids({ ...declared("^0.1.0"), ...installed("0.1.0.4") })).toEqual([]);
    expect(ids({ ...declared("^0.1.0"), "bun.lock/x": "", "node_modules/am-i-done/package.json/x": "" })).toEqual([]);
  });

  it("ignores an install or a lockfile it cannot read a version from", () => {
    expect(ids({ ...declared("^0.1.0"), "node_modules/am-i-done/package.json": "{", "bun.lock": "{" })).toEqual([]);
    expect(ids({ ...declared("^0.1.0"), "node_modules/am-i-done/package.json": "{}", "bun.lock": "{}" })).toEqual([]);
    expect(ids({ ...declared("^0.1.0"), ...locked("am-i-done@github:example/am-i-done#0.1.0") })).toEqual([]);
    const scoped = '{"packages":{"@example/am-i-done":["@example/am-i-done@0.1.0"]}}';
    expect(ids({ ...declared("^0.1.0"), "bun.lock": scoped })).toEqual([]);
  });
});

describe("scripts and the Bun pin", () => {
  it("wants an am-i-done script, and suggests the one init writes", () => {
    const [finding] = findings({ "package.json": manifest({ scripts: { test: "bun test" } }) });
    expect(finding?.id).toBe("missing-am-i-done-script");
    expect(finding?.how).toContain(SCRIPTS["am-i-done"]);
  });

  it("wants an exact Bun, no older than bun lint", () => {
    for (const packageManager of [undefined, "npm@10.0.0", "bun@latest", "bun@1.4.5"])
      expect(ids({ "package.json": manifest({ packageManager }) })).toEqual(["unpinned-bun"]);
    for (const packageManager of ["bun@1.5.0", "bun@1.5.0+sha512.abc", "bun@1.10.0"])
      expect(ids({ "package.json": manifest({ packageManager }) })).toEqual([]);
  });
});

describe("lint, format, typecheck and the temp preload", () => {
  const TMP = '[test]\npreload = ["am-i-done/tmp/preload"]\n';

  it("reports a legacy config at the root, migrated or not", () => {
    expect(findings({ "biome.jsonc": "{}" })[0]?.title).toContain("still in the tree");
    const before = findings({ "bunfig.toml": TMP, "eslint.config.js": "", ".prettierrc": "{}" });
    expect(before.map((finding) => finding.id)).toEqual(["legacy-linter"]);
    expect(before[0]?.detected).toBe(".prettierrc, eslint.config.js");
    expect(before[0]?.title).toContain("still runs through");
    expect(ids({ ".prettierrc": "{}", "vendor/tool/.eslintrc.json": "{}" })).toEqual([]);
  });

  it("does not take Prettier the library for Prettier the formatter", () => {
    expect(ids({ "package.json": manifest({ dependencies: { prettier: "3.0.0" } }) })).toEqual([]);
  });

  it("reports the lint and fmt tables bunfig.toml lacks", () => {
    expect(ids({ "bunfig.toml": `lint = false\n# [fmt]\n${TMP}` })).toEqual(["missing-bun-lint", "missing-bun-fmt"]);
    expect(ids({ "bunfig.toml": TMP, "src/index.ts": undefined })).toEqual([]);
    expect(ids({ "bunfig.toml": TMP, "biome.json": "{}" })).toEqual(["legacy-linter"]);
  });

  it("wants a tsconfig.json for TypeScript sources only", () => {
    expect(ids({ "tsconfig.json": undefined })).toEqual(["missing-tsconfig"]);
    expect(ids({ "tsconfig.json": undefined, "src/index.ts": undefined, "src/index.js": "" })).toEqual([]);
    expect(ids({ "tsconfig.json": undefined, "src/index.ts": undefined, "samples/a.ts": "" })).toEqual([]);
  });

  it("wants the temp preload where there are tests, unless a local file may load it", () => {
    const preload = (value: string): Tree => ({ "bunfig.toml": `[lint]\n[fmt]\n[test]\n${value}\n` });
    for (const value of ["", '# preload = ["am-i-done/tmp/preload"]', 'preload = ["am-i-done/tmp"]'])
      expect(ids(preload(value))).toEqual(["missing-tmp-preload"]);
    for (const value of ['"am-i-done/tmp/preload"', '["./test/setup.ts"]', '["test/setup.ts"]'])
      expect(ids(preload(`preload = ${value}`))).toEqual([]);
    expect(ids({ ...preload(""), "src/index.spec.ts": undefined, "notes.test.md": "" })).toEqual([]);
    expect(ids({ ...preload(""), "src/index.spec.ts": undefined, "src/index_test.ts": "" })).toEqual([
      "missing-tmp-preload",
    ]);
  });
});

describe("loosened-gate", () => {
  it("names each default that done.toml loosens", () => {
    const [finding] = findings({
      "done.toml":
        '[run]\nrerun = "pass"\n[stages]\nrecommended = false\n[rules]\nrecommended = false\n[suppression]\nrequire_issue = false\n',
    });
    expect(finding?.id).toBe("loosened-gate");
    expect(finding?.detected.split("; ")).toHaveLength(4);
  });

  it("accepts an explicit list of stages", () => {
    expect(ids({ "done.toml": '[stages]\nrecommended = false\nload = ["rules"]\n' })).toEqual([]);
  });
});

describe("missing-agent-instructions", () => {
  it("accepts any agent's file, in any directory, and no other Markdown", () => {
    const without = { "AGENTS.md": undefined };
    for (const path of ["CLAUDE.md", ".claude/CLAUDE.md", "packages/a/AGENTS.md", ".cursor/rules/gate.mdc"])
      expect(ids({ ...without, [path]: "x" })).toEqual([]);
    expect(ids({ ...without, "docs/agents-notes.md": "x" })).toEqual(["missing-agent-instructions"]);
  });
});

describe("ci-without-gate", () => {
  const ci = (text: string, more: Tree = {}): string[] => ids({ ".github/workflows/ci.yml": text, ...more });
  const step = (value: object, job: object = {}, top: object = {}): string =>
    JSON.stringify({ on: "push", jobs: { a: { steps: [{ run: "bun test" }, value], ...job } }, ...top });

  it("reports the workflows that run on a change, when every step is one it knows", () => {
    const setup = `on: pull_request
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
        with: { bun-version: 1.5.0 }
      - run: bun install --frozen-lockfile
      - name: Check
        run: |
          bun lint --max-warnings 0 && bun fmt --check
          bun run verify
`;
    const [finding, ...rest] = findings({
      "package.json": manifest({ scripts: { ...SCRIPTS, verify: "bun check && bun test", test: "bun test" } }),
      ".github/workflows/ci.yml": setup,
      ".github/workflows/release.yaml": JSON.stringify({ on: { push: { tags: ["v*"] } }, jobs: {} }),
    });
    expect(rest).toEqual([]);
    expect(finding?.id).toBe("ci-without-gate");
    expect(finding?.detected).toEndWith("change: .github/workflows/ci.yml");
    for (const install of ["npm ci", "npm install", "pnpm install --frozen-lockfile", "yarn install"])
      expect(ci(workflow(install))).toEqual(["ci-without-gate"]);
  });

  it("reads every form of the trigger", () => {
    const on = (event: unknown) => JSON.stringify({ on: event, jobs: { a: { steps: [{ run: "bun test" }] } } });
    for (const event of [
      "push",
      ["push"],
      ["pull_request"],
      "pull_request_target",
      { merge_group: {} },
      { push: null },
    ])
      expect(ci(on(event))).toEqual(["ci-without-gate"]);
    expect(ci(on({ push: { branches: ["main"], tags: ["v*"] } }))).toEqual(["ci-without-gate"]);
    for (const event of ["schedule", { push: { tags: ["v*"] } }, undefined]) expect(ci(on(event))).toEqual([]);
  });

  it("says nothing when any workflow mentions the gate, wherever it does", () => {
    expect(ci(step({ run: "bun run am-i-done" }))).toEqual([]);
    expect(ci(step({ run: "bun check" }, {}, { env: { CHECK: "bun run am-i-done" } }))).toEqual([]);
    expect(ci(`${workflow("bun test")} # am-i-done runs elsewhere`)).toEqual([]);
    const nightly = { ".github/workflows/nightly.yml": workflow("bun run am-i-done", "schedule") };
    expect(ci(workflow("bun test"), nightly)).toEqual([]);
  });

  it("says nothing when a command is not one it knows", () => {
    for (const run of [
      ...["bash scripts/ci", "scripts/check", "./ci.sh", "bun scripts/ci.ts", "make ci", "turbo run check", "nx test"],
      ...["$CHECK", "${{ env.CHECK }}", "${{ vars.CHECK }}", "bun test $ARGS", "bun test ${{ inputs.args }}"],
      ...[
        "bun run --filter '*' check",
        "bun run missing",
        "cd pkg && bun test",
        "bun test | tee log",
        "bun test; ./ci",
      ],
      ...["bun test `cat args`", "CI=1 bun test", "bun test || true", "npm test", "bunx tsc", "# later\nbun test"],
    ])
      expect(ci(step({ run }))).toEqual([]);
  });

  it("says nothing when a step, job or workflow does more than it knows", () => {
    for (const uses of ["./.github/actions/ci", "example/ci@v1", "actions/checkout/sub@v1"])
      expect(ci(step({ uses }))).toEqual([]);
    expect(ci(step({ run: "bun test", "working-directory": "pkg" }))).toEqual([]);
    expect(ci(step({ run: "bun test", shell: "bash {0}" }))).toEqual([]);
    expect(ci(step({}))).toEqual([]);
    expect(ci(step({ run: "bun test" }, { defaults: { run: { "working-directory": "pkg" } } }))).toEqual([]);
    expect(ci(step({ run: "bun test" }, {}, { defaults: { run: { shell: "sh" } } }))).toEqual([]);
    const reusable = { on: "push", jobs: { a: { uses: "example/ci/.github/workflows/ci.yml@v1" } } };
    expect(ci(JSON.stringify(reusable))).toEqual([]);
  });

  it("follows package scripts, with the ones that run around them", () => {
    const scripts = (more: object): Tree => ({ "package.json": manifest({ scripts: { ...SCRIPTS, ...more } }) });
    const loop = scripts({ check: "bun run all", all: "bun run check" });
    expect(ci(workflow("bun run all"), loop)).toEqual(["ci-without-gate"]);
    for (const more of [
      { all: "bun run am-i-done" },
      { all: "bun run deeper", deeper: "make" },
      { all: "bun test", preall: "make" },
      { all: "bun test", postall: "make" },
      { all: "bun lint", lint: "make" },
      { all: "bun install", postinstall: "make" },
      { all: "npm ci", prepare: "make" },
    ])
      expect(ci(workflow("bun run all"), scripts(more))).toEqual([]);
  });

  it("says nothing when another workflow on a change is unclear, or the gate may run in another system", () => {
    expect(ci(workflow("bun test"), { ".github/workflows/other.yml": workflow("make") })).toEqual([]);
    for (const text of ["on: [push\njobs: {", "- a list\n", ""])
      expect(ci(workflow("bun test"), { ".github/workflows/other.yml": text })).toEqual([]);
    for (const path of [".gitlab-ci.yml", ".circleci/config.yml"])
      expect(ci(workflow("bun test"), { [path]: "" })).toEqual([]);
  });

  it("still reads the workflows when there is no package.json", () => {
    expect(ci(workflow("bun test"), { "package.json": undefined })).toEqual([
      "missing-package-json",
      "ci-without-gate",
    ]);
  });
});
