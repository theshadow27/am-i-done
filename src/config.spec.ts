import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CONFIG_FILE, findRoot, loadConfig, parseConfig } from "./config.js";
import { tmpDir } from "./tmp.js";

describe("parseConfig", () => {
  it("fills every default from an empty file", () => {
    const config = parseConfig("", "/repo");
    expect(config.root).toBe("/repo");
    expect(config.run).toEqual({
      deadline_seconds: 1200,
      timeout_seconds: 300,
      cores: 0,
      rerun: "diagnose",
      out_dir: ".am-i-done",
      strip_env: ["NODE_ENV", "GIT_*"],
    });
    expect(config.stages).toEqual({
      recommended: true,
      load: [],
      skip: [],
      dirs: ["scripts/stages"],
      modes: {},
      "fail-first": { enabled: false, base: "origin/main", mode: "report" },
    });
    expect(config.rules.recommended).toBe(true);
    expect(config.rules.slowRuleMs).toBe(5000);
    expect(Object.keys(config.rules.categories)).toContain("architecture");
    expect(config.suppression.require_issue).toBe(true);
    expect(config.cache).toEqual({ skip: true, max_age_minutes: 60, specs: false });
  });

  it("reads values", () => {
    const config = parseConfig('[run]\nrerun = "off"\ncores = 2\n[stages]\nload = ["typecheck"]\n', "/r");
    expect(config.run.rerun).toBe("off");
    expect(config.run.cores).toBe(2);
    expect(config.stages.load).toEqual(["typecheck"]);
  });

  it("rejects unknown keys and bad values, naming each", () => {
    expect(() => parseConfig('[run]\nrerun = "sometimes"\ntypo = 1\n', "/r")).toThrow(/run\.rerun[\s\S]*run/);
    expect(() => parseConfig("nonsense = true\n", "/r")).toThrow(/\(root\)/);
  });

  it("wants a reason citing an issue for every skip, unless issues are not required", () => {
    expect(() => parseConfig('[stages]\nskip = ["lint"]\n', "/r")).toThrow(/stages\.skip\.0: Invalid input/);
    expect(() =>
      parseConfig(
        '[stages]\nskip = [{ id = "lint", reason = "editor" }]\n[rules]\nskip = [{ id = "x", reason = "y" }]',
        "/r",
      ),
    ).toThrow(/stages\.skip "lint": the reason must cite an issue[\s\S]*rules\.skip "x"/);
    const loose = parseConfig(
      '[stages]\nskip = [{ id = "lint", reason = "editor" }]\n[suppression]\nrequire_issue = false',
      "/r",
    );
    expect(loose.stages.skip).toEqual([{ id: "lint", reason: "editor" }]);
  });

  it("reads [stages.fail-first], and rejects an unknown key, mode, or a base git would take for an option", () => {
    const at = (text: string) => parseConfig(`[stages.fail-first]\n${text}`, "/p").stages["fail-first"];
    expect(at('enabled = true\nmode = "fail"')).toEqual({ enabled: true, base: "origin/main", mode: "fail" });
    expect(() => at("typo = 1")).toThrow(/stages\.fail-first: .*typo/);
    expect(() => at('mode = "off"')).toThrow("stages.fail-first.mode");
    expect(() => at('base = "--all"')).toThrow("stages.fail-first.base: expected a git ref");
  });

  it("wants an issue in a waiver's reason", () => {
    const waive = (reason: string) =>
      parseConfig(`[[suppression.waive]]\nrule = "a"\nfile = "b.json"\nreason = "${reason}"\n`, "/r");
    expect(waive("generated (#1)").suppression.waive).toHaveLength(1);
    expect(() => waive("generated")).toThrow('suppression.waive "a" in b.json: the reason must cite an issue');
  });

  it("rejects text that is not TOML", () => {
    expect(() => parseConfig("[run\n", "/r")).toThrow(/not valid TOML/);
  });
});

describe("findRoot / loadConfig", () => {
  it("walks up to the nearest done.toml", async () => {
    using dir = tmpDir();
    writeFileSync(join(dir.path, CONFIG_FILE), "[cache]\nskip = false\n");
    const nested = join(dir.path, "a", "b");
    mkdirSync(nested, { recursive: true });
    expect(findRoot(nested)).toBe(dir.path);
    const config = await loadConfig(nested);
    expect(config.root).toBe(dir.path);
    expect(config.cache.skip).toBe(false);
  });

  it("stops at the repository's root", () => {
    using dir = tmpDir();
    writeFileSync(join(dir.path, CONFIG_FILE), "");
    const repo = join(dir.path, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "src"));
    expect(findRoot(join(repo, "src"))).toBeUndefined();
    writeFileSync(join(repo, CONFIG_FILE), "");
    expect(findRoot(join(repo, "src"))).toBe(repo);
  });

  it("falls back to defaults rooted at cwd", async () => {
    using dir = tmpDir();
    expect(findRoot(dir.path)).toBeUndefined();
    const config = await loadConfig(dir.path);
    expect(config.root).toBe(dir.path);
    expect(config.run.rerun).toBe("diagnose");
  });
});
