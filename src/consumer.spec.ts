import { describe, expect, it } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./tmp.js";

/**
 * Consumers type-check this package's source under their own settings, since it ships as
 * TypeScript. So it must compile in a project that has none of this repo's flags, under each module
 * resolution a Bun project is likely to use: no `allowImportingTsExtensions`, nothing beyond strict.
 */
const ROOT = join(import.meta.dir, "..");

describe("a project that imports the package", () => {
  it.each(["bundler", "nodenext"])("type-checks with moduleResolution %s", (resolution) => {
    using dir = tmpDir("consumer-");
    mkdirSync(join(dir.path, "node_modules", "@types"), { recursive: true });
    symlinkSync(ROOT, join(dir.path, "node_modules", "am-i-done"));
    symlinkSync(join(ROOT, "node_modules", "@types", "bun"), join(dir.path, "node_modules", "@types", "bun"));
    symlinkSync(join(ROOT, "node_modules", "bun-types"), join(dir.path, "node_modules", "bun-types"));
    const module = resolution === "nodenext" ? "nodenext" : "preserve";
    writeFileSync(
      join(dir.path, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, module, moduleResolution: resolution, types: ["bun"] },
      }),
    );
    writeFileSync(join(dir.path, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(
      join(dir.path, "x.rule.ts"),
      'import type { Rule, Stage } from "am-i-done";\nimport { tmpDir } from "am-i-done/tmp";\n' +
        "export const r: Rule | undefined = undefined;\nexport const s: Stage | undefined = undefined;\nexport const t = tmpDir;\n",
    );
    const r = Bun.spawnSync(["bun", "check", "--no-script"], { cwd: dir.path, stdout: "pipe", stderr: "pipe" });
    expect(r.stdout.toString() + r.stderr.toString()).toContain("No type errors");
    expect(r.exitCode).toBe(0);
  });
});
