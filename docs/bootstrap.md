# Setting up am-i-done in a project

This guide takes a project from nothing (or from a gate of its own) to `bun run am-i-done` being its
definition of done. Most of it is about choosing: which built-ins to keep, which samples to copy,
what to write yourself, and what to leave alone. It comes from moving several real projects onto
the package, from a 60-file CLI to a 3,600-file data monorepo, so where it says "usually", that is
what happened.

## 1. Install, and run the rules first

```sh
bun add -d am-i-done
bunx am-i-done init            # done.toml, package.json scripts, .gitignore; never overwrites a file
bun run doing-it-wrong         # the rules alone, before anything else
```

Start with the rules, not the stages. The built-in stages (bun-version, lint, bun-lint, bun-fmt,
rules, typecheck, test) need no setup beyond the tool's own config, and rarely need changing. The built-in rules are where the work is: on an
existing codebase they find things in the first minutes, and most of what they find is real. In
the projects this guide comes from:

- `no-empty-catch` found dozens to over a hundred handlers that swallow errors with no reason
  given. Almost all were deliberate, and a few were bugs.
- `no-raw-temp` found specs that leaked temp directories.
- Lint, now failing on warnings, found dead constants and unused imports.

Expect that, and budget for it. Then:

1. **Fix what is real.** For an empty catch that is deliberate, the fix is a comment saying why,
   inside the handler: `catch { /* ENOENT: already gone */ }`, or
   `.catch(() => /* absent means not cached */ null)`.
2. **Suppress what is right as it is,** with a reason and an issue:
   `// doing-it-wrong-ignore <rule>: <why> (#123)`. Open the tracking issue first, so every
   waiver can cite it.
3. **Turn the rest into issues.**

Do not start by loosening (`skip`, `exclude`, `require_issue = false`). Each of those has a place,
covered below, but the place is never "the gate was red on day one".

## 2. The built-in stages

| Stage       | Runs                                                                                  | Turns on when                            |
| ----------- | ------------------------------------------------------------------------------------- | ---------------------------------------- |
| bun-version | checks the running Bun is `packageManager`'s                                          | package.json pins `bun@x.y.z`            |
| lint        | `biome check --write --error-on-warnings` (check-only in CI, pre-commit and pre-push) | there is a biome.json                    |
| bun-lint    | `bun lint --max-warnings 0` (`--fix` locally; check-only in CI, pre-commit, pre-push) | bunfig.toml has `[lint]`                 |
| bun-fmt     | `bun fmt` (writes locally; `--check` in CI, pre-commit and pre-push)                  | bunfig.toml has `[fmt]`                  |
| rules       | the rule engine                                                                       | always                                   |
| typecheck   | `bun check --no-script`                                                               | there is a tsconfig.json                 |
| test        | `bun test`, with a per-spec cache locally                                             | always; a project with no specs fails it |

Each run prints which stages it left out and why ("left out: lint (no biome.json)"). To replace one,
write a project stage with the same id in `scripts/stages/`.

Projects replaced the built-in when:

- **typecheck:** a monorepo needed `bun check --all`.
- **test:** a project had its own batching test runner, with retries, accounting and timeouts;
  keep it, and call it from a `test` stage.

Everything else ran on the built-ins unchanged.

**Time the suite before choosing stages.** A 14-second suite can be run by three stages in CI (test,
coverage, spec accounting) and nobody minds. A 10-minute suite cannot: run it once, and have the
other checks read its output, or keep them to CI.

## 3. Choosing rules

### The built-ins: keep them all

All ten are on with `[rules] recommended = true`. Turning one off takes
`skip = [{ id = "...", reason = "... (#123)" }]`, and the reason is where you find out whether
you meant it. In the ports, the only built-ins that needed help were ones that had false positives;
they were fixed in the package, not skipped in the project.

### Samples: copy the idea, check it against what you have

[`samples/`](../samples/README.md) has rules and stages for common mistakes: tests that pass without
testing anything, workspace import boundaries, leaked home paths, a coverage ratchet, and more. Copy
a sample with its fixtures, then edit the constant at its top: a cap, a list of globs, an allow-list.

When a project already has a rule with the same idea, compare the two before replacing yours. The
fastest way to compare is to run your old fixtures against the sample:

- When the sample catches everything your fixtures do, take the sample.
- When it misses some, keep yours. In the ports, about half the time a project's own rule caught
  more:
  - a "warns against it" heuristic that reads sentences, not words;
  - root code counted as a package of its own;
  - type-only imports counted as edges.
- When the sample is a different policy (per-file coverage floors where you had a global one),
  keep yours. Changing policy is a separate decision from changing tools.

### Your own rules: what is worth writing

The rules that earned their keep in real projects were about the project's own shape, which no
general linter knows:

- **Layering:** which package may import which, written as an allow-list. Include type-only
  imports: a layer violation through a type still couples the code.
- **Ownership:** only one module may call an API, mint a branded type, or read a config key.
- **Config drift:** a Dockerfile's `COPY` lines against package.json `workspaces`; pinned tool
  versions in an image.
- **Agent hygiene:** a CLAUDE.md under a byte cap; agent briefs that name a model; agents told not
  to touch checkouts they do not own.

A rule is worth writing when a mistake has happened twice. Write the fixture first, from the real
mistake. A rule that has never caught anything is a cost, and the engine says so: a rule that
inspects no file fails the run.

## 4. Choosing stages

Stages beyond the built-ins that projects kept, roughly in order of how often:

- **Hook specs.** If git hooks live in a dot-directory, `bun test` from the root skips them. Add a
  stage that runs them from inside the directory.
- **Coverage.** A ratchet that only goes up: the coverage-ratchet sample's per-file floors, or a
  global threshold.
- **Spec accounting.** `bun test` can exit 0 while a spec file registered nothing (empty,
  commented out, a module that failed to load). The specs-ran sample catches that. A richer
  version also checks the file set did not change mid-run.
- **Orphans.** Modules no entry point reaches.
  - The sample follows relative imports only. In a workspace that imports siblings by package
    name, it would call every package dead: use a resolver that knows the workspace, or give each
    package its entry points.
  - Remember that rule and stage files are entry points too: am-i-done loads them by glob.
- **Stale TODOs** (CI only). TODOs and waivers that cite a closed issue.
- **Project checks that were already scripts:** example files that must parse, shellcheck over the
  install script, a regression replay. Wrap each existing script in a stage, don't rewrite it.
  A stage for a tool that is missing fails, it does not skip: leave out `enabled` for those.

Modes decide when each runs. Keep each check in the mode it was in: pre-commit is static and fast,
pre-push adds tests, CI adds the slow and the networked. Before changing a check's mode, write down
why.

Give a long stage an explicit `timeoutMs`, sized from real CI runs. The default 300 s is far below
a monorepo's suite under load.

**Each function stage runs in a process of its own.** That is what lets a deadline end it, but
nothing it loads is shared with the next stage. Checks that each load the same expensive thing (the
whole monorepo's file model, an import graph) belong in one stage that loads it once and runs them
in turn, reporting each by name. In one port, merging six such checks saved a minute of CI.

**A stage that records something about the run** (a pass stamp, a ledger handed from one stage to
the next) reads `AM_I_DONE_RUN_ID`, the same for every stage of a run, and `AM_I_DONE_WHOLE`, `1`
only when every stage of the mode runs. A partial run (`--only`, `--skip`) must not record a pass.

A custom mode (`--mode sync` for a "make the repo consistent" subset) gets every built-in whose
`modes` allow it. To keep a built-in out, set its modes in done.toml:
`[stages] modes = { lint = ["default", "pre-commit", "pre-push", "ci"] }`.

**Measure CI on the runner it runs on.** On a shared self-hosted runner the load average belongs to
every job on the machine, so a suite that sizes its workers from it, or a timing stage with a budget,
is at the mercy of the other jobs. Compare against the old gate on the same runner, on the same day,
before blaming the port.

## 5. Moving from a gate of your own

Most projects that adopt this already have a gate: a script that runs typecheck, lint and tests, a
few check scripts, maybe a rule engine. Moving it over:

1. **Inventory behaviour, not just steps.** List every step per mode. Then list what the runner does
   around them:
   - env it sets for the whole run;
   - servers it starts before the tests;
   - what it does before and after the run;
   - how it handles `--only` and `--skip`.

   The steps map to stages. The behaviour around them is what has no direct equivalent, and is what
   gets lost.

2. **Delete what the package does.** Typically:
   - the runner itself: modes, deadlines, process-group reaping, the agent log file;
   - the rule engine;
   - an `install` step;
   - a "TODO needs an issue" meta-rule, since waivers must cite one now;
   - `no-as-any`, `shell-injection`, import cycles, and the empty-catch rules.
3. **Port rules mechanically.**
   - Old fixtures usually carry over by renaming (`x.fixture.ts` to `<id>__x.ts.fixture`). Old
     JSDoc `@expect` and `@path` lines still work. Convert them with a script, then let the engine
     say which no longer fit.
   - Rules written on the TypeScript compiler API move to `ctx.ast()` (TSESTree). The move is
     mechanical: `ts.isCallExpression(n)` becomes `n.type === "CallExpression"`.
   - A rule that follows an import into another file uses `ctx.ast(path)`.
   - The engine runs one rule over every file, then the next rule. An old engine that ran file by
     file could keep a "last file" memo; under the package that memo is rebuilt for every rule. Key
     anything derived per file (a parse, a classification, a comment-stripped copy) by path for the
     whole run. One port went from 7 s to under 5 s that way.
   - A rule's own spec that ran the old engine directly uses `testRule(rule, files)` (exported),
     or becomes fixtures.
   - Diff the old and new lists of scanned files before anything else. When they differ, you are
     changing what the rules see, not just how they run. Scope with `exclude`; `include` narrowing
     works too, and the built-in rules' fixtures keep passing either way.
4. **Sweep the old suppression syntax** to `doing-it-wrong-ignore <rule>: <reason> (#issue)`. Use a
   tool that knows what a comment is: a plain search and replace also rewrites guidance strings that
   mention the syntax. Expect the engine to report suppressions that no longer suppress anything:
   every port found some.
   - Port rules in parallel by area, each agent owning its rules' files. A rule file that fails to
     load is reported and left out, so the rest keep running.
5. **Wire hooks and CI.**
   - Hooks call `bun run am-i-done --pre-commit` and `--pre-push`. Keep any classification the old
     hooks did, such as skipping a docs-only commit.
   - CI calls `bun run am-i-done`, which runs in CI mode because `CI=true`.
   - A CI job without the data some stages need runs with `--skip <stage>`. The run then says what
     it left out, and is never cached.
6. **Commit in slices** (install, rules, stages, deletion, fixes), each one passing the hook. Do the
   whole port in the tree first, then commit it in slices.

## 6. When a file cannot follow the rules

- **Generated files:** list them in `[rules] exclude`, mirroring the linter's ignores (`biome.json`,
  or `ignorePatterns` in bunfig.toml). They are build output, so this is not loosening.
- **A project's own temp helper** (the one file that makes temp directories by hand, for the rest
  to use) gets one file waiver: `// doing-it-wrong-ignore-file no-raw-temp: <why> (#issue)`.
- **A file that cannot carry a comment** (JSON, a published package whose comments are checked for
  what they may say, vendored code that is never edited) is waived in done.toml with
  `[[suppression.waive]]`. The waiver names the rule, the file, and text on the line, or no text
  for the whole file. Like a comment, it fails the run once it waives nothing.
- **Code another team or another PR owns:** exclude it by exact path, never a glob, with a comment
  that cites the issue for the follow-up. Where a project gates some paths behind an owner's review,
  hold their exceptions as `[[suppression.waive]]` entries in done.toml and leave the files
  untouched, so the port does not need that review. The edits that move the waivers back into the
  files go in a follow-up the owner reviews.
- **A file that already waives the same thing its own way:** a `biome-ignore` with a reason for
  Biome's `noExplicitAny`, or an `eslint-disable-next-line` with a reason for
  `@typescript-eslint/no-explicit-any`, already waives an `as any`, and `no-as-any` honours both.
  Where a built-in rule disagrees with a waiver the project already has, report it to the package
  rather than add a second one on the same line.
- **A project whose waivers are permanent, reasoned exceptions,** not debt:
  `[suppression] require_issue = false` keeps the reason and drops the issue. Every other check
  stays (missing reason, unused suppression). Choose it deliberately and write down why.

## 7. Afterwards

- Put the definition of done in CLAUDE.md (or AGENTS.md); the README has a paragraph to paste.
- When an agent says "done", the gate has said it first.
- When a mistake happens twice, write the rule, starting from its fixture.
