import { describe, expect, it } from "bun:test";

import { BIOME_LEFTOVERS, describeFindings, REACT_ACT, scanOutput } from "./output-guard.js";

const OUTPUT = [
  "unrelated",
  "Warning: not wrapped in act(...) before any spec",
  "src/a.spec.tsx:",
  "\x1b[33mWarning: An update to X inside a test was not wrapped in act(...)\x1b[39m",
  "Warning: not wrapped in act(...) again",
  "src/b.test.ts:",
  "You seem to have overlapping act() calls",
].join("\n");

describe("scanOutput", () => {
  it("finds every matching line and the spec it appeared under", () => {
    const findings = scanOutput(OUTPUT, REACT_ACT);
    expect(findings.map((f) => f.file)).toEqual([undefined, "src/a.spec.tsx", "src/a.spec.tsx", "src/b.test.ts"]);
    expect(findings[1]?.line).toBe("Warning: An update to X inside a test was not wrapped in act(...)");
    expect(findings[3]?.why).toMatch(/timed out inside act/);
  });

  it("finds nothing in clean output", () => {
    expect(scanOutput("all good\nsrc/a.spec.ts:\n 3 pass", REACT_ACT)).toEqual([]);
  });

  it("matches biome's leftover diagnostics but not their code frames", () => {
    const biome = "src/x.ts:3:1 lint/style/useTemplate  FIXABLE\n  > 3 │ code lint/a/b";
    expect(scanOutput(biome, BIOME_LEFTOVERS)).toHaveLength(1);
  });
});

describe("describeFindings", () => {
  it("counts, groups by spec, and lists each fix once", () => {
    const text = describeFindings(scanOutput(OUTPUT, REACT_ACT));
    expect(text.split("\n")).toEqual([
      "4 unacceptable line(s) in output that otherwise passed:",
      "  (no spec header)  ×1  Warning: not wrapped in act(...) before any spec",
      "  src/a.spec.tsx  ×2  Warning: An update to X inside a test was not wrapped in act(...)",
      "  src/b.test.ts  ×1  You seem to have overlapping act() calls",
      `  → ${REACT_ACT[0]?.why}`,
      `  → ${REACT_ACT[1]?.why}`,
    ]);
  });
});
