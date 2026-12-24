# Setting up am-i-done in a project

This guide takes a project from nothing (or from a gate of its own) to `bun run am-i-done` being its
definition of done. Most of it is about choosing: which built-ins to keep, which samples to copy,
what to write yourself, and what to leave alone. It also covers two habits that keep the gate
honest once agents write much of the code: Zod schemas in a `types` package (or a shared `types`
module), and the workflow that takes a change from build through review to merge. It comes from
moving several real projects onto the package, from a 60-file CLI to a 3,600-file data monorepo,
so where it says "usually", that is what happened.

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
   waiver can cite it. A waiver for a permanent decision may cite the closed issue that records it.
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
| test        | `bun test`, with a per-spec cache locally                                             | not in pre-commit; having no specs fails |
| fail-first  | the tests a change adds, on the base ref, where they must fail                        | opted in; in pre-push and CI             |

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

They are all on with `[rules] recommended = true`. Turning one off takes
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
  imports: a layer violation through a type still couples the code. A leaf `types` package of Zod
  schemas (section 7) belongs on that list.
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
- **Stale TODOs** (CI only). TODOs and waivers that cite a closed issue. The sample cannot tell
  finished work from a decision on record: where waivers cite closed issues on purpose (section 6),
  let your copy of the stage check TODOs only. The waivers stay.
- **Project checks that were already scripts:** example files that must parse, shellcheck over the
  install script, a regression replay. Wrap each existing script in a stage, don't rewrite it.
  A stage for a tool that is missing fails, it does not skip: leave out `enabled` for those.

**Split a slow suite into test classes** once some specs start processes and most do not: the unit specs
then run before every commit, and the rest in CI. This package's own suite took 54 seconds; its unit
class takes one. A coverage threshold needs a stage that adds the classes up (the README says how).

Modes decide when each runs. Keep each check in the mode it was in: pre-commit is fast (static
checks, and a unit class that takes a second or so),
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
  stays (missing reason, unused suppression). Choose it deliberately and write down why. For a few
  such exceptions, keep the setting on: each waiver cites the issue where the decision was made, and
  that issue may be closed.

## 7. Start with Zod in a types package

A TypeScript interface is gone at runtime. At every I/O boundary (an API payload, JSON config, a
database row, IPC, a tool input) the value arrives as data the compiler never saw. The type the
rest of the code trusts is only as good as the check that produced it. When that check is missing,
a common repair is `as any`, and the types drift from the data.

Start a new TypeScript project by defining the domain schemas with Zod in one place, and inferring
the TypeScript types from them:

```ts
import { z } from "zod";

export const Order = z.object({
  id: z.string().min(1),
  total: z.number().nonnegative(),
});
export type Order = z.infer<typeof Order>;
```

Where that place lives:

- **A workspace:** a dedicated `types` package that is a leaf. It depends on Zod, and on no other
  package of yours. Every other package imports the schemas and the inferred types from it. Other
  packages cannot form an import cycle through it, because it imports none of them. Modules inside
  the package can still cycle with each other; keep those imports one way.
- **A single-package repo:** a shared `types` module (`src/types.ts`, or `src/types/`) that the
  rest of the package imports. It holds the schemas and the inferred types, and it imports Zod
  and nothing else from the package.

A schema that one module owns, such as a config file's or one API client's, may stand beside that
module instead. The one leaf place is for what several modules share: move a schema there when a second
module needs it.

Parse at the boundary, then pass the inferred type inward. `JSON.parse` and `Response.json()` are
typed as returning `any`, so the compiler will not stop unparsed input from flowing into typed
code. Treat those values as `unknown`, or parse them immediately at the boundary with the Zod
schema, so `any` never leaks into the rest of the codebase. One schema is the source of both the
runtime check and the type: a second `interface Order` beside it will drift. `z.infer<typeof Order>`
is the type.

That is what keeps `no-as-any` from becoming the repair. A parsed value is typed. An unparsed
value treated as `unknown` stays unusable until it is parsed. The defensive checks that otherwise
pile up at every caller live once, in the schema.

On an existing codebase, start at the boundaries that already lie: the config file, the API
client, the row mapper. Move one boundary at a time onto a schema, and delete the interface that
duplicated it. In a large composite project monorepo for a web service, start with the payloads
that cross a process.

## 8. Agent-driven workflow

The gate says whether the tree is finished. It does not say whether the work was the right work,
or whether review is done. When agents run most of the changes, write the workflow down (CLAUDE.md,
AGENTS.md, or a skill they load) so every agent does the same thing. The baseline:

- **One PR per issue.** The PR does what the issue asked. Unrelated changes, work outside the
  issue's scope, belong in a new issue rather than this PR. Commits that address review findings
  on the issue's own work stay on the PR.
- **Review until findings converge.** Keep reviewing while the blocking count drops and the areas
  under discussion stop shifting. When they stop converging (the same findings return, or new
  areas keep opening), the orchestrator decides: fix, merge with the remaining gap recorded,
  escalate, or rescope. Looping forever, and merging because the last round was quiet, both skip
  that decision.
- **Machine-readable review disposition.** Each finding is recorded as accept, reject, or defer,
  in a form a checker can read: a JSON file or a structured comment. A single label cannot carry
  one disposition per finding. A status checker on the merge path reads that record and blocks
  merge while a blocking finding has no disposition, or is accepted and still unfixed. A review
  that lives only in prose is a review the merge path cannot enforce.
- **Rejecting a single finding.** The reason goes in the PR description, and the same reviewer reads the
  head again with it. The implementer does not settle it alone.
- **Bot reviewer comments are input.** Triage them: reproduce, decide, reply. Apply a comment
  when it holds. Leave one that does not, with the reason. Do not obey them unread, and do not
  ignore them unread.
- **Adversarial review for shared rules and principles.** A change to a shared rule, a principle,
  or the gate itself is reviewed by someone (or an agent) whose brief is to find how the change
  can be gamed, or how it weakens the rule. Confirming the author's intent is a different job.
- **A standing completeness checklist in every reviewer brief.** The brief lists what "complete"
  means for this project: the gate passed, tests cover the change, docs match, the issue's "done
  when" is met. Reviewers check the list, and the diff.
- **Fail-first tests.** Fail-first applies to tests for bug fixes and new behaviour: those tests
  should fail on the base ref without the change. A test that already passes there tests something
  that was already true. Write that test first. The `fail-first` stage
  checks this; start it in report mode. Characterization tests written to pin existing
  behaviour before a refactor are expected to pass on the base ref.
- **CI jobs that pass without doing the work.** A scheduled job that exits 0 when credentials
  are missing, a check skipped because a secret is unset, a matrix cell that never runs: these
  look green and check nothing. Read the job log, and the status. A job that cannot run should
  fail, or the workflow should say it left the work out. On this gate, `--skip <stage>` is how a
  run records a deliberate omission: the run names what it left out, and is never cached. It does
  not detect a missing credential; someone has to pass the flag.

The orchestrator is whoever merges: a person, or an agent given that role. The implementer does
not merge their own unreviewed work.

## 9. Checking an existing setup

A gate that nobody runs, or that passes by skipping, looks the same from the outside as one that
works. Check it by hand now and then, and after any change to CI. None of this needs a tool.
An agent skill does it too, and recommends what is worth adopting. `am-i-done init --skill` installs it
along with everything else `init` writes; [the README](../README.md#the-doctor-skill) says how to copy
only the skill.

**Follow the gate from CI.** Start at the CI configuration and follow each command until it reaches
`am-i-done`, or a tool that does something else.

- **The trigger.** It has to run on a change before that change merges: on pull requests, or on pushes
  to every branch. A tag, a schedule or a manual run is too late. Whether the job is _required_ is in
  the repository's branch protection, not in the tree.
- **A merge queue.** GitHub's queue tests a commit of its own, and starts only workflows that list the
  `merge_group` event beside `pull_request`. Every required check and status has to report on that
  commit, or the merge fails.
- **The command.** The gate may be behind a package.json script (and its `pre` and `post` scripts), a
  shell script with no extension, a task runner such as Make, Turborepo or Nx, a reusable workflow, a
  composite action, or a variable. A step may run in another directory, with another package.json. The
  whole pipeline may be on another CI system. `bun run test` runs the `test` script; `bun test` is
  Bun's own test runner and does not.
- **The environment.** When `CI` or `GITHUB_ACTIONS` is set, `am-i-done` runs the CI stages, and the
  fixers only check. Empty, `0` and `false` count as not set, for both. Where neither is set, set
  `CI=true` for the job: otherwise the fixers rewrite the checkout and then pass. `--ci` does not stop
  them: it only picks the stages.
- **What is left out.** `bunx --no-install am-i-done --list --ci` prints the stages of CI mode, and the
  built-ins left out with the reason. A stage with `ci: false` is listed too, marked `skipped in ci`: it
  does not run where `CI` or `GITHUB_ACTIONS` is set. A stage whose `ci` is a function is not marked, and
  may decide the same when it runs. `--only`, `--from` and `--skip` run part of the gate: something
  has to run the rest. `am-i-done init`, `--list` and `--help` check nothing.

**Look for jobs that pass by skipping.** The usual forms:

- a script that runs `exit 0` when a variable is empty;
- `|| true`, or `continue-on-error: true`, on a step that is meant to block;
- an `if:` that is never true, such as one on a secret that pull requests from forks do not get. On
  GitHub a job skipped by its `if:` counts as passed, even when it is required;
- a path filter that leaves out files the check depends on;
- a test command that matches no files, or whose filter has gone stale.

Read what the step is for before changing it. An optional upload may fail, and a script may leave
early when there is nothing to do. Then read the log of a recent run: it says what ran.

**Check the hooks.** Read the hook, not only its name. `git config core.hooksPath` is set per clone, so
look for what sets it for everyone, such as a `prepare` script. A hook manager keeps its commands in
its own files.

**Check the version.** What runs is what bun.lock resolves, not the range in package.json. A
`catalog:` entry takes its version from the root package.json, and `overrides` win over both.

## 10. Afterwards

- Put the definition of done in CLAUDE.md (or AGENTS.md); the README has a paragraph to paste.
- Put the agent workflow (section 8) in the same place, so every agent that runs the gate also
  knows how a change is reviewed and merged.
- When an agent says "done", the gate has said it first.
- When a mistake happens twice, write the rule, starting from its fixture.
