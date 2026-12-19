import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "../tmp.js";
import { bunfigHas } from "./bunfig.js";

describe("bunfigHas", () => {
  it("is false when bunfig.toml is missing or has no such table", () => {
    using dir = tmpDir();
    expect(bunfigHas(dir.path, "lint")).toBe(false);
    writeFileSync(join(dir.path, "bunfig.toml"), "[test]\npreload = []\n# [lint]\n");
    expect(bunfigHas(dir.path, "lint")).toBe(false);
    expect(bunfigHas(dir.path, "fmt")).toBe(false);
  });

  it("sees a table, a child table, and an array of tables", () => {
    using dir = tmpDir();
    writeFileSync(join(dir.path, "bunfig.toml"), "[lint] # opted in\n[fmt.sortImports]\nsortImports = true\n");
    expect(bunfigHas(dir.path, "lint")).toBe(true);
    expect(bunfigHas(dir.path, "fmt")).toBe(true);
    writeFileSync(join(dir.path, "bunfig.toml"), '[[lint.overrides]]\nfiles = ["*.spec.ts"]\n');
    expect(bunfigHas(dir.path, "lint")).toBe(true);
  });
});
