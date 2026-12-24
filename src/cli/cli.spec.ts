import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { PlannedStage } from "../runner.js";
import { recordingLogger } from "../testing.js";
import { tmpDir } from "../tmp.js";
import type { Stage } from "../types.js";
import { amIDone, type CliProcess, type Io, listPlan, runCli, select, stripEnv, without } from "./am-i-done.js";
import { doingItWrong } from "./doing-it-wrong.js";
import { init, SCRIPTS, SKILL, TEMPLATES } from "./init.js";

const STAGE = (id: string, command: string | string[], extra = "") =>
  `export default { id: "${id}", description: "${id} stage", command: ${JSON.stringify(command)}${extra} };\n`;

/** A project with no built-ins, two local stages and one local rule. */
function project(files: Record<string, string> = {}) {
  const dir = tmpDir();
  const all: Record<string, string> = {
    "done.toml": "[stages]\nrecommended = false\n[rules]\nrecommended = false\n[cache]\nskip = false\n",
    "scripts/stages/first.stage.ts": STAGE("first", "true", ', phase: "setup"'),
    "scripts/stages/second.stage.ts": STAGE("second", "true", ', modes: ["default"]'),
    "scripts/rules/no-todo.rule.ts":
      'export default { id: "no-todo", type: "pattern", category: "conventions", pattern: /\\bTODO\\b/g, scold: "No TODOs.", guidance: ["Do it."] };\n',
    "scripts/rules/fixtures/no-todo__a.ts.fixture": "// @expect 1\nTODO();\n",
    "src/a.ts": "export const a = 1;\n",
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(join(dir.path, path, ".."), { recursive: true });
    writeFileSync(join(dir.path, path), content);
  }
  return dir;
}

const io = (
  cwd: string,
  env: Record<string, string | undefined> = {},
): Io & { console: ReturnType<typeof recordingLogger> } => ({
  cwd,
  env: { PATH: process.env["PATH"], ...env },
  console: recordingLogger(),
  isTTY: false,
});

describe("am-i-done", () => {
  it("prints help", async () => {
    const run = io("/");
    expect(await amIDone(["--help"], run)).toBe(0);
    expect(run.console.text()).toContain("Usage: am-i-done");
  });

  it("runs the mode's stages and passes", async () => {
    using dir = project();
    const run = io(dir.path);
    expect(await amIDone([], run)).toBe(0);
    expect(run.console.text()).toContain("✅ Done");
  });

  it("picks the mode from a flag, --mode, or CI", async () => {
    using dir = project();
    for (const [args, env] of [
      [["--pre-commit"], {}],
      [["--mode", "ci"], {}],
      [[], { CI: "true" }],
    ] as const) {
      const run = io(dir.path, env);
      expect(await amIDone(["--list", ...args], run)).toBe(0);
      expect(run.console.text()).not.toContain("second");
    }
  });

  it("tells a stage which test classes the run includes, whatever --only narrows it to", async () => {
    const show =
      'export default { id: "show", description: "d", command: async (o) => ({ success: true, warnings: [`has ${JSON.stringify(o.testClasses)}`] }) };\n';
    const base = "[stages]\nrecommended = false\n[cache]\nskip = false\n";
    const classes = ["unit", "integration", "e2e"].map((c) => `[tests.${c}]\nfiles = ["${c}/**"]\n`).join("");
    const shows = async (expected: string, toml: string, args: string[]) => {
      using dir = project({ "done.toml": toml, "scripts/stages/show.stage.ts": show });
      const run = io(dir.path);
      expect(await amIDone(args, run)).toBe(0);
      expect(run.console.text()).toContain(`has ${expected}\n`);
    };
    await shows("undefined", base, ["--only", "show"]);
    await shows('["unit"]', base + classes, ["--only", "show", "--pre-push"]);
    await shows('["unit","integration","e2e"]', base + classes, ["--only", "show", "--ci"]);
    const without = ["--skip", "unit", "--skip", "integration", "--skip", "e2e"];
    await shows("[]", base + classes, ["--ci", ...without]);
  });

  it("refuses a mode no stage declares, two modes at once, and a core count that is not one", async () => {
    using dir = project();
    await expect(amIDone(["--mode", "pre-psuh"], io(dir.path))).rejects.toThrow(
      'no stage declares mode "pre-psuh". Modes: ci, default, pre-commit, pre-push',
    );
    await expect(amIDone(["--pre-push", "--pre-commit"], io(dir.path))).rejects.toThrow(
      "one mode at a time: pre-commit, pre-push",
    );
    for (const cores of ["banana", "0", "1.5"])
      await expect(amIDone(["--cores", cores], io(dir.path))).rejects.toThrow(
        `--cores takes a whole number of cores, not "${cores}"`,
      );
    using custom = project({ "scripts/stages/second.stage.ts": STAGE("second", "true", ', modes: ["nightly"]') });
    expect(await amIDone(["--mode", "nightly", "--list"], io(custom.path))).toBe(0);
  });

  it("says which stages were left out for want of their tools", async () => {
    using dir = project({
      "scripts/stages/third.stage.ts": STAGE("third", "true", ', enabled: () => "no third.json"'),
    });
    const run = io(dir.path);
    expect(await amIDone(["--list"], run)).toBe(0);
    expect(run.console.lines[0]).toBe("info left out: third (no third.json)");
  });

  it("names the test classes a run leaves out, and runs one by name", async () => {
    using dir = project({
      "done.toml":
        "[stages]\nrecommended = false\n[rules]\nrecommended = false\n[cache]\nskip = false\n" +
        '[tests]\nunit.files = ["src/*.spec.ts"]\nintegration.files = ["it/**"]\n',
      "src/a.spec.ts": 'import { test } from "bun:test";\ntest("unit ran", () => {});\n',
      "it/b.spec.ts": 'import { test } from "bun:test";\ntest("integration ran", () => {});\n',
    });
    const local = io(dir.path);
    expect(await amIDone(["-v"], local)).toBe(0);
    expect(local.console.lines[0]).toBe("info left out: integration (runs in mode ci, or with --only integration)");
    expect(local.console.text()).toContain("unit ran");
    expect(local.console.text()).not.toContain("integration ran");
    const asked = io(dir.path);
    expect(await amIDone(["-v", "--only", "integration"], asked)).toBe(0);
    expect(asked.console.text()).toContain("integration ran");
    expect(asked.console.text()).not.toContain("left out");
  });

  it("lists the plan without running it", async () => {
    using dir = project();
    const run = io(dir.path);
    expect(await amIDone(["--list"], run)).toBe(0);
    expect(run.console.lines[0]).toBe(
      'info Mode "default":\n  1. first                setup   first stage\n  2. second               check   second stage  after first',
    );
  });

  it("fails, and under an agent names the kept log", async () => {
    using dir = project({ "scripts/stages/second.stage.ts": STAGE("second", "false") });
    const run = io(dir.path, { AM_I_DONE_AI: "1" });
    expect(await amIDone(["--serial", "--no-fail-fast", "-v"], run)).toBe(1);
    const kept = run.console.lines.find((l) => l.startsWith("error Full log: "))?.slice("error Full log: ".length);
    expect(kept !== undefined && existsSync(kept)).toBe(true);
  });

  it("runs one stage with --only, and from one with --from", async () => {
    using dir = project({ "scripts/stages/first.stage.ts": STAGE("first", "false", ', phase: "setup"') });
    expect(await amIDone(["--only", "second", "--cores", "2"], io(dir.path))).toBe(0);
    expect(await amIDone(["--from", "2"], io(dir.path))).toBe(0);
    expect(await amIDone([], io(dir.path))).toBe(1);
  });

  it("tells each stage its run's id and whether the run is whole", async () => {
    const record = `export default { id: "second", description: "s", command: async ({ env, root }) => {
      const { appendFileSync } = await import("node:fs");
      appendFileSync(root + "/seen", env.AM_I_DONE_WHOLE + " " + (env.AM_I_DONE_RUN_ID ?? "").length + "\\n");
      return true;
    } };\n`;
    using dir = project({ "scripts/stages/second.stage.ts": record });
    expect(await amIDone([], io(dir.path))).toBe(0);
    expect(await amIDone(["--only", "second"], io(dir.path))).toBe(0);
    expect(await amIDone(["--no-cache"], io(dir.path))).toBe(0);
    expect(readFileSync(join(dir.path, "seen"), "utf8")).toBe("1 36\n0 36\n1 36\n");
  });

  it("leaves a stage out with --skip, says the run is not a full one, and refuses an unknown id", async () => {
    using dir = project({ "scripts/stages/first.stage.ts": STAGE("first", "false", ', phase: "setup"') });
    const run = io(dir.path);
    expect(await amIDone(["--skip", "first"], run)).toBe(0);
    expect(run.console.lines).toContain("warn ⚠ not a full run: --skip left out first");
    await expect(amIDone(["--skip", "nope"], io(dir.path))).rejects.toThrow('--skip: no stage "nope" in this run');
  });
});

describe("select", () => {
  const s = (id: string): Stage => ({ id, description: id, command: "true" });
  const plan: PlannedStage[] = [
    { stage: s("a"), deps: [] },
    { stage: s("b"), deps: [0] },
    { stage: s("c"), deps: [0, 1] },
  ];
  it("narrows the plan and its dependencies", () => {
    expect(select(plan)).toEqual(plan);
    expect(select(plan, "c")).toEqual([{ stage: s("c"), deps: [] }]);
    expect(select(plan, undefined, "b")).toEqual([
      { stage: s("b"), deps: [] },
      { stage: s("c"), deps: [0] },
    ]);
    expect(select(plan, "1")[0]?.stage.id).toBe("a");
    expect(() => select(plan, "zz")).toThrow('no stage "zz" in this mode. Stages: a, b, c');
    expect(() => select(plan, "9")).toThrow('no stage "9"');
  });

  it("keeps where each stage came from, which a function stage needs to run", () => {
    const fromModule: PlannedStage[] = plan.map((p) => ({ ...p, module: `/m/${p.stage.id}.stage.ts` }));
    expect(select(fromModule, "b")[0]?.module).toBe("/m/b.stage.ts");
    expect(select(fromModule, undefined, "b").map((p) => p.module)).toEqual(["/m/b.stage.ts", "/m/c.stage.ts"]);
    expect(without(fromModule, ["a"]).map((p) => p.module)).toEqual(["/m/b.stage.ts", "/m/c.stage.ts"]);
  });

  it("drops skipped stages, and the dependencies on them", () => {
    expect(without(plan, ["b"])).toEqual([
      { stage: s("a"), deps: [] },
      { stage: s("c"), deps: [0] },
    ]);
    expect(without(plan, [])).toEqual(plan);
  });

  it("lists a stage with no dependencies plainly", () => {
    expect(listPlan([{ stage: s("a"), deps: [] }], "m")).toBe(`Mode "m":\n  1. ${"a".padEnd(20)} check   a`);
  });

  it("marks a stage that sits a context out, but not one whose function decides that when it runs", () => {
    const marks = (stage: Partial<Stage>) =>
      listPlan([{ stage: { ...s("a"), ...stage }, deps: [] }], "ci").split("check   a")[1];
    expect(marks({ ci: false })).toBe("  skipped in ci");
    expect(marks({ sh: false, ai: false })).toBe("  skipped in sh, ai");
    expect(marks({ ci: true, sh: () => false })).toBe("");
  });
});

describe("stripEnv", () => {
  it("drops exact names and prefixes", () => {
    expect(stripEnv({ NODE_ENV: "x", GIT_DIR: "y", GITHUB: "z", KEEP: "k" }, ["NODE_ENV", "GIT_*"])).toEqual({
      GITHUB: "z",
      KEEP: "k",
    });
  });
});

describe("runCli", () => {
  const fake = (argv: string[]) => {
    const handlers = new Map<string, () => void>();
    const exits: number[] = [];
    const proc: CliProcess = {
      argv: ["bun", "cli", ...argv],
      env: {},
      stdout: {},
      cwd: () => "/",
      on: (event, listener) => handlers.set(event, listener),
      exit: (code) => void exits.push(code),
    };
    return { proc, handlers, exits };
  };

  it("exits with the command's code, passing it the arguments", async () => {
    const { proc, exits } = fake(["x"]);
    await runCli(async (argv, cliIo) => (argv[0] === "x" && cliIo.isTTY === false ? 3 : 0), proc, recordingLogger());
    expect(exits).toEqual([3]);
  });

  it("prints a thrown error and exits 2", async () => {
    const { proc, exits } = fake([]);
    const console = recordingLogger();
    await runCli(
      async () => {
        throw new Error("bad config");
      },
      proc,
      console,
    );
    await runCli(
      async () => {
        throw "plain";
      },
      proc,
      console,
    );
    expect(exits).toEqual([2, 2]);
    expect(console.lines).toEqual(["error bad config", "error plain"]);
  });

  it("aborts on the first signal and exits 130; exits at once on the second", async () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const { proc, handlers, exits } = fake([]);
      await runCli(
        async (_argv, cliIo) => {
          handlers.get(signal)?.();
          const aborted = cliIo.interrupt?.aborted;
          handlers.get(signal)?.();
          return aborted ? 1 : 0;
        },
        proc,
        recordingLogger(),
      );
      expect(exits).toEqual([130, 130]);
    }
  });

  it("fails an exit that comes before the command returns, whatever its code", async () => {
    const { proc, handlers } = fake([]);
    const console = recordingLogger();
    await runCli(
      async () => {
        handlers.get("exit")?.();
        return 0;
      },
      proc,
      console,
    );
    expect(proc.exitCode).toBe(1);
    expect(console.text()).toContain("something called process.exit");
    proc.exitCode = 0;
    handlers.get("exit")?.();
    expect(proc.exitCode).toBe(0);
  });

  it("as a real process, a stage module calling process.exit(0) cannot pass the gate", async () => {
    using dir = project({ "scripts/stages/quit.stage.ts": "process.exit(0);\nexport default {};\n" });
    const gate = Bun.spawn(["bun", join(import.meta.dir, "../../bin/am-i-done.ts")], {
      cwd: dir.path,
      env: { PATH: process.env["PATH"] },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await gate.exited).toBe(1);
  });
});

describe("doing-it-wrong", () => {
  it("prints help, and lists the rules", async () => {
    using dir = project();
    const help = io(dir.path);
    expect(await doingItWrong(["-h"], help)).toBe(0);
    expect(help.console.text()).toContain("Usage: doing-it-wrong");
    const list = io(dir.path);
    expect(await doingItWrong(["--list"], list)).toBe(0);
    expect(list.console.text()).toContain("no-todo");
  });

  it("passes a clean tree, and fails one with a violation", async () => {
    using clean = project();
    expect(await doingItWrong([], io(clean.path))).toBe(0);
    using dirty = project({ "src/b.ts": "TODO();\n" });
    const run = io(dirty.path);
    expect(await doingItWrong(["--all"], run)).toBe(1);
    expect(run.console.lines[0]).toStartWith("error ✗ no-todo (1)");
    expect(await doingItWrong(["--rule", "no-todo", "src/a.ts"], io(dirty.path))).toBe(0);
  });

  it("prints per-rule timings when asked, and names a rule over the budget", async () => {
    using dir = project({
      "done.toml":
        "[stages]\nrecommended = false\n[rules]\nrecommended = false\nslowRuleMs = 1\n[cache]\nskip = false\n",
      "scripts/rules/slow-rule.rule.ts":
        'export default { id: "slow-rule", type: "check", category: "conventions", scold: "slow", guidance: ["speed up"], check(ctx) { Bun.sleepSync(20); if (ctx.file.relativePath.endsWith("hit.ts")) ctx.violated(1, 1, "hit"); return ctx.checked(); } };\n',
      "scripts/rules/fixtures/slow-rule__a.ts.fixture": "// @expect 1\n// @path src/hit.ts\nexport {};\n",
    });
    const timed = io(dir.path);
    expect(await doingItWrong(["--timings"], timed)).toBe(0);
    expect(timed.console.text()).toContain("rule timings (slowest first):");
    expect(timed.console.text()).toContain("slow-rule");
    expect(timed.console.text()).toMatch(/visited, \d+ checked/);
    expect(timed.console.text()).toContain('rule "slow-rule" took');
    expect(timed.console.text()).toContain("slowest files:");
  });

  it("reads paths against the working directory, and fails one that matches nothing", async () => {
    using dirty = project({ "src/b.ts": "TODO();\n", "srcb/c.ts": "TODO();\n" });
    for (const [cwd, path] of [
      [dirty.path, "./src"],
      [dirty.path, "src/"],
      [join(dirty.path, "src"), "."],
      [join(dirty.path, "src"), "b.ts"],
    ] as const) {
      const run = io(cwd);
      expect(await doingItWrong([path], run)).toBe(1);
      expect(run.console.text()).toContain("src/b.ts:1:1");
      expect(run.console.text()).not.toContain("srcb/");
    }
    const typo = io(dirty.path);
    expect(await doingItWrong(["scr"], typo)).toBe(1);
    expect(typo.console.text()).toContain('"scr" does not exist');
    // A file that exists but that no rule checks, as a hook passes on, is not an error.
    writeFileSync(join(dirty.path, "NOTES.txt"), "notes\n");
    expect(await doingItWrong(["NOTES.txt"], io(dirty.path))).toBe(0);
  });
});

describe("init", () => {
  it("this repository's own gate installs first, as the script init writes does", () => {
    const { scripts } = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const install = SCRIPTS["am-i-done"].replace(/am-i-done$/, "");
    expect(scripts["am-i-done"]).toBe(`${install}bun bin/am-i-done.ts`);
    // --silent also hides why a stale lockfile failed.
    expect(install).toBe("bun install --frozen-lockfile --no-summary && ");
  });

  it("this repository's own git hooks are the ones init writes", () => {
    const own = join(import.meta.dir, "../../.githooks");
    const names = readdirSync(join(TEMPLATES, "hooks")).sort();
    expect(names).toEqual(["pre-commit", "pre-push"]);
    expect(readdirSync(own).sort()).toEqual(names);
    for (const name of names) {
      expect(readFileSync(join(own, name), "utf8")).toBe(readFileSync(join(TEMPLATES, "hooks", name), "utf8"));
      // git passes over a hook its owner cannot execute, with only a hint. The other bits are the umask's.
      expect(statSync(join(own, name)).mode & 0o100).toBe(0o100);
    }
  });

  it("prints help", async () => {
    const run = io("/");
    expect(await init(["--help"], run)).toBe(0);
    expect(run.console.text()).toContain("Usage: am-i-done init");
  });

  it("sets up a project, and a second run keeps everything", async () => {
    using dir = tmpDir();
    writeFileSync(join(dir.path, "package.json"), JSON.stringify({ name: "p", scripts: { test: "bun test" } }));
    writeFileSync(join(dir.path, ".gitignore"), "node_modules/");
    const first = io(dir.path);
    expect(await init([], first)).toBe(0);
    expect(first.console.text()).toContain("created  done.toml");
    expect(JSON.parse(readFileSync(join(dir.path, "package.json"), "utf8")).scripts).toEqual({
      test: "bun test",
      ...SCRIPTS,
    });
    expect(readFileSync(join(dir.path, ".gitignore"), "utf8")).toBe("node_modules/\n.am-i-done/\n");
    expect(existsSync(join(dir.path, "scripts/rules/fixtures/todo-cites-issue__tracked.ts.fixture"))).toBe(true);

    const second = io(dir.path);
    await init([], second);
    expect(second.console.text()).not.toContain("created");
    expect(second.console.text()).not.toContain("added");
  });

  it("installs hooks when asked, and copes with no package.json or git", async () => {
    using dir = tmpDir();
    const run = io(dir.path);
    await init(["--hooks"], run);
    expect(statSync(join(dir.path, ".githooks/pre-commit")).mode & 0o111).toBeTruthy();
    expect(run.console.text()).toContain("skipped  package.json scripts");
    expect(run.console.text()).toContain("failed   git config core.hooksPath");
    expect(readFileSync(join(dir.path, ".gitignore"), "utf8")).toBe(".am-i-done/\n");

    using repo = tmpDir();
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo.path });
    const inRepo = io(repo.path);
    await init(["--hooks"], inRepo);
    expect(inRepo.console.text()).toContain("set      git config core.hooksPath .githooks");
  });

  it("installs the doctor skill when asked, and never overwrites it", async () => {
    using dir = tmpDir();
    const installed = join(dir.path, ".claude/skills/am-i-done-doctor/SKILL.md");
    await init([], io(dir.path));
    expect(existsSync(installed)).toBe(false);

    const run = io(dir.path);
    expect(await init(["--skill"], run)).toBe(0);
    expect(run.console.text()).toContain("created  .claude/skills/am-i-done-doctor/SKILL.md");
    expect(readFileSync(installed, "utf8")).toBe(readFileSync(join(TEMPLATES, SKILL), "utf8"));

    writeFileSync(installed, "edited\n");
    const again = io(dir.path);
    await init(["--skill"], again);
    expect(again.console.text()).toContain("kept     .claude/skills/am-i-done-doctor/SKILL.md");
    expect(readFileSync(installed, "utf8")).toBe("edited\n");
  });

  it("leaves another hook manager's hooksPath alone, and keeps package.json's indentation", async () => {
    using repo = tmpDir();
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo.path });
    Bun.spawnSync(["git", "config", "core.hooksPath", ".husky"], { cwd: repo.path });
    writeFileSync(join(repo.path, "package.json"), '{\n\t"name": "p"\n}\n');
    const run = io(repo.path);
    await init(["--hooks"], run);
    expect(run.console.text()).toContain("kept     git config core.hooksPath .husky");
    const git = Bun.spawnSync(["git", "config", "core.hooksPath"], { cwd: repo.path });
    expect(git.stdout.toString().trim()).toBe(".husky");
    expect(readFileSync(join(repo.path, "package.json"), "utf8")).toStartWith('{\n\t"name": "p",\n\t"scripts": {');
  });
});

describe("am-i-done's local skip", () => {
  const cached = () => {
    const dir = project({ "done.toml": "[stages]\nrecommended = false\n[rules]\nrecommended = false\n" });
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir.path });
    return dir;
  };

  it("skips an unchanged state that passed, and runs again after a change or with --no-cache", async () => {
    using dir = cached();
    expect(await amIDone([], io(dir.path))).toBe(0);
    const again = io(dir.path);
    expect(await amIDone([], again)).toBe(0);
    expect(again.console.text()).toContain("this exact state passed 0 min ago");
    const forced = io(dir.path);
    await amIDone(["--no-cache"], forced);
    expect(forced.console.text()).not.toContain("exact state passed");
    writeFileSync(join(dir.path, "src/a.ts"), "export const a = 2;\n");
    const changed = io(dir.path);
    await amIDone([], changed);
    expect(changed.console.text()).not.toContain("exact state passed");
    const ci = io(dir.path, { CI: "true" });
    await amIDone([], ci);
    expect(ci.console.text()).not.toContain("exact state passed");
  });

  it.each([
    ["changed", ["packages/app/src/a.ts", "packages/lib/b.ts", "bun.lock", "packages/app/src/two words é.ts"]],
    ["untracked", ["packages/app/src/new ü.ts", "packages/lib/new.ts", "nested/src/a.ts"]],
  ])("sees every edit to %s files of the repository from a project below its top", async (kind, edited) => {
    using dir = project();
    const root = join(dir.path, "packages/app");
    const put = (path: string, text: string) => {
      mkdirSync(join(dir.path, path, ".."), { recursive: true });
      writeFileSync(join(dir.path, path), text);
    };
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir.path });
    put(
      "packages/app/done.toml",
      '[run]\nrerun = "off"\n' + "[stages]\nrecommended = false\n[rules]\nrecommended = false\n",
    );
    put("packages/app/scripts/stages/only.stage.ts", STAGE("only", ["sh", "-c", "! grep -rq 'BA[D]' ../.."]));
    if (kind === "changed") for (const path of edited) put(path, "committed");
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "all");
    git("init", "-q", "nested"); // A repository of its own, which this one lists as `nested/`.
    const gate = async () => {
      const run = io(root);
      const code = await amIDone([], run);
      return run.console.text().includes("exact state passed") ? "skipped" : code;
    };
    // The first edit makes each a changed file; the second changes nothing git status prints.
    for (const path of edited) put(path, "good");
    expect([await gate(), await gate()]).toEqual([0, "skipped"]);
    for (const path of edited) {
      put(path, "BAD");
      expect([path, await gate()]).toEqual([path, 1]);
      put(path, "good");
    }
    expect(await gate()).toBe("skipped");
  });

  it("does not record a pass whose stages changed the tree", async () => {
    using dir = cached();
    writeFileSync(join(dir.path, "scripts/stages/second.stage.ts"), STAGE("second", "touch src/new.ts"));
    expect(await amIDone([], io(dir.path))).toBe(0);
    const again = io(dir.path);
    await amIDone([], again);
    expect(again.console.text()).not.toContain("exact state passed");
  });

  it("runs when the state cannot be read", async () => {
    using dir = project({ "done.toml": "[stages]\nrecommended = false\n[rules]\nrecommended = false\n" });
    expect(await amIDone([], io(dir.path))).toBe(0);
    expect(await amIDone([], io(dir.path))).toBe(0);
  });
});
