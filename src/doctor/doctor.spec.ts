import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir, tmpFile } from "../tmp.js";
import { CHECKS, rangeBehind } from "./checks.js";
import { formatHuman, formatJson } from "./format.js";
import { bunfigHas, bunfigPreloadsTmp, inspect, lockfileVersion, parseBunfig, targetRoot } from "./inspect.js";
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
  it("reads package.json, linter configs, and ignores sample trees", () => {
    using dir = tmpDir();
    writeTree(dir.path, {
      "package.json": JSON.stringify({
        name: "root",
        scripts: { format: "prettier --write ." },
        dependencies: { prettier: "3.0.0" },
        devDependencies: { "am-i-done": "^0.1.0" },
        peerDependencies: { zod: "4.0.0" },
      }),
      "biome.jsonc": "{}\n",
      "eslint.config.js": "export default [];\n",
      ".prettierrc": "{}\n",
      "bunfig.toml": "# [lint]\nfmt.printWidth = 100\n",
      "samples/demo/src/index.ts": "export {};\n",
      "src/a.ts": "export {};\n",
      "src/a.spec.ts": "export {};\n",
    });
    const snapshot = inspect(dir.path);
    expect(snapshot.rootManifest?.name).toBe("root");
    expect(snapshot.biomeConfig).toBe("biome.jsonc");
    expect(snapshot.hasEslint).toBe(true);
    expect(snapshot.hasPrettier).toBe(true);
    expect(snapshot.sourceFileCount).toBe(2);
    expect(snapshot.testFileCount).toBe(1);
    expect(bunfigHas(snapshot.bunfigData, "lint")).toBe(false);
    expect(bunfigHas(snapshot.bunfigData, "fmt")).toBe(true);
    expect(bunfigHas(undefined, "fmt")).toBe(false);
  });

  it("records parse errors, resolved versions, and bunfig preloads", () => {
    using dir = tmpDir();
    writeTree(dir.path, { "package.json": "{", "done.toml": "[run\n" });
    const broken = inspect(dir.path);
    expect(broken.packageJsonError).toBeDefined();
    expect(broken.doneTomlError).toMatch(/not valid TOML/);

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
    expect(lockfileVersion("{}")).toBeUndefined();
    expect(lockfileVersion('{"packages":{"am-i-done":"am-i-done@0.1.0"}}')).toBeUndefined();

    using biome = tmpDir();
    writeTree(biome.path, { "biome.json": "{}\n", "src/a.ts": "export {};\n" });
    expect(inspect(biome.path).biomeConfig).toBe("biome.json");

    using currentInstall = tmpDir();
    writeTree(currentInstall.path, {
      ...wellConfigured(),
      "node_modules/am-i-done/package.json": JSON.stringify({ version: VERSION }),
    });
    expect(ids(currentInstall.path)).not.toContain("outdated-am-i-done");
  });
});

describe("runDoctor", () => {
  it("runs a caller-supplied check without changing the formatter", () => {
    using dir = tmpDir();
    writeTree(dir.path, wellConfigured());
    const extra: DoctorCheck = {
      id: "always-note",
      category: "ci",
      run: () => [
        {
          id: "always-note",
          category: "ci",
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
    });
    const found = ids(dir.path);
    expect(found).toContain("missing-done-toml");
    expect(found).toContain("missing-am-i-done-dependency");
    expect(found).toContain("missing-am-i-done-script");
    expect(found).toContain("missing-bun-lint");
    expect(found).toContain("missing-bunfig");
    expect(found).toContain("missing-tsconfig");
    expect(found).not.toContain("missing-ci");
    expect(found).not.toContain("missing-agent-instructions");
  });

  it("reports nothing on a well-configured repository", () => {
    using dir = tmpDir();
    writeTree(dir.path, wellConfigured());
    expect(runDoctor(dir.path).findings).toEqual([]);
  });
});

describe("structured config checks", () => {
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

  it("treats a missing am-i-done script as a package.json lookup", () => {
    using dir = tmpDir();
    writeTree(dir.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.5.0",
        scripts: { test: "bun test" },
        devDependencies: { "am-i-done": VERSION },
      }),
    });
    expect(ids(dir.path)).toContain("missing-am-i-done-script");
  });

  it("flags a commented-out tmp preload and a broken bunfig", () => {
    using preload = tmpDir();
    writeTree(preload.path, {
      ...wellConfigured(),
      "bunfig.toml": '[lint]\n[fmt]\n# preload = ["am-i-done/tmp/preload"]\n[test]\n',
    });
    expect(ids(preload.path)).toContain("missing-tmp-preload");

    using broken = tmpDir();
    writeTree(broken.path, { ...wellConfigured(), "bunfig.toml": "[[[\n" });
    const found = ids(broken.path);
    expect(found).toContain("invalid-bunfig");
    expect(found).not.toContain("missing-bun-lint");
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

  it("ignores a sample-only TypeScript tree", () => {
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
  it("compares semver ranges against the running release", () => {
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
    expect(rangeBehind("npm:am-i-done@0.1.0", VERSION)).toBe(false);
    expect(rangeBehind("", VERSION)).toBe(false);
    expect(rangeBehind("github:example/am-i-done", VERSION)).toBe(false);
    expect(rangeBehind("^0.1.0 || ^9.0.0", "0.4.0")).toBe(false);
    expect(rangeBehind("0.4.0-beta.1", "0.4.0")).toBe(true);
    expect(rangeBehind(">0.1.0", "0.4.0")).toBe(false);
    expect(rangeBehind("<0.2.0", "0.4.0")).toBe(true);
    expect(rangeBehind("1.2.3 - 2.0.0", "0.4.0")).toBe(false);
    expect(rangeBehind("<=0.1.0", "0.4.0")).toBe(true);
    expect(rangeBehind("^0.0.3", "0.4.0")).toBe(true);
    expect(rangeBehind(">=0.1.0 <0.2.0", "0.4.0")).toBe(true);
    expect(rangeBehind(">0.0.1 <=0.2.0", "0.4.0")).toBe(true);
    expect(rangeBehind(">=0.0.1 >=0.1.0", "0.0.0")).toBe(false);
    expect(rangeBehind(">=0.1.0 >=0.0.1", "0.0.0")).toBe(false);
    expect(rangeBehind(">=0.1.0 >0.1.0", "0.0.0")).toBe(false);
    expect(rangeBehind("<0.3.0 <0.2.0", "0.4.0")).toBe(true);
    expect(rangeBehind("<0.2.0 <0.3.0", "0.4.0")).toBe(true);
    expect(rangeBehind("<=0.2.0 <0.2.0", "0.4.0")).toBe(true);
  });
});

describe("individual checks", () => {
  it("covers upgrade, pin, loosened gate, and preload hits and misses", () => {
    using outdated = tmpDir();
    writeTree(outdated.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.4.5",
        scripts: { test: "bun test" },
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
    expect(ids(empty.path)).toEqual(["missing-done-toml", "missing-package-json"]);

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

    using loadOnly = tmpDir();
    writeTree(loadOnly.path, {
      ...wellConfigured(),
      "done.toml": '[stages]\nrecommended = false\nload = ["rules"]\n',
    });
    expect(ids(loadOnly.path)).not.toContain("loosened-gate");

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

    using biome = tmpDir();
    writeTree(biome.path, { ...wellConfigured(), "biome.json": "{}\n" });
    expect(ids(biome.path)).toContain("legacy-linter");

    using unpinned = tmpDir();
    writeTree(unpinned.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": VERSION },
      }),
    });
    expect(ids(unpinned.path)).toContain("unpinned-bun");

    using catalog = tmpDir();
    writeTree(catalog.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.5.0",
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": "catalog:" },
      }),
    });
    expect(ids(catalog.path)).not.toContain("outdated-am-i-done");

    using noLintTable = tmpDir();
    writeTree(noLintTable.path, {
      ...wellConfigured(),
      "bunfig.toml": '[fmt]\n[test]\npreload = ["am-i-done/tmp/preload"]\n',
    });
    expect(ids(noLintTable.path)).toContain("missing-bun-lint");

    using noManifest = tmpDir();
    writeTree(noManifest.path, { "done.toml": "", "src/a.ts": "export {};\n", "tsconfig.json": "{}\n" });
    expect(ids(noManifest.path)).toContain("missing-package-json");

    using biomeOnly = tmpDir();
    writeTree(biomeOnly.path, {
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.5.0",
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": VERSION },
      }),
      "done.toml": "",
      "biome.json": "{}\n",
      "src/index.ts": "export {};\n",
      "tsconfig.json": "{}\n",
    });
    expect(ids(biomeOnly.path)).toContain("missing-bunfig");
    expect(ids(biomeOnly.path)).not.toContain("missing-bun-lint");

    using catalogInstall = tmpDir();
    writeTree(catalogInstall.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.5.0",
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": "catalog:" },
      }),
      "node_modules/am-i-done/package.json": JSON.stringify({ version: "0.0.1" }),
    });
    expect(ids(catalogInstall.path)).not.toContain("outdated-am-i-done");

    using catalogLock = tmpDir();
    writeTree(catalogLock.path, {
      ...wellConfigured(),
      "package.json": JSON.stringify({
        name: "example-cli",
        packageManager: "bun@1.5.0",
        scripts: { "am-i-done": "am-i-done" },
        devDependencies: { "am-i-done": "catalog:" },
      }),
      "bun.lock": '{"packages":{"am-i-done":["am-i-done@0.0.1"]}}\n',
    });
    expect(ids(catalogLock.path)).not.toContain("outdated-am-i-done");

    using notes = tmpDir();
    const withoutTests = wellConfigured();
    delete withoutTests["src/index.spec.ts"];
    writeTree(notes.path, { ...withoutTests, "notes.test.md": "not a spec\n" });
    expect(ids(notes.path)).not.toContain("missing-tmp-preload");

    using underscored = tmpDir();
    writeTree(underscored.path, {
      ...withoutTests,
      "foo_test.ts": "export {};\n",
      "bar_spec.ts": "export {};\n",
      "bunfig.toml": "[lint]\n[fmt]\n",
    });
    expect(ids(underscored.path)).toContain("missing-tmp-preload");
  });
});
