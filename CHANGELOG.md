# Changelog

What changed for projects that use `am-i-done`, newest first. Before 1.0 a minor version can change
behaviour.

## Unreleased

## 0.13.3 - 2026-12-27

- Fixed: an interrupted run sent each running stage SIGTERM twice, which could cut off a command's last
  output while it cleaned up after the first signal.
- `skills/zero-backlog` in the repository: a skill that sets up another repository the way this one works, and
  takes its backlog to zero. It is not in the npm package.

## 0.13.2 - 2026-12-23

- The summary of a failed `rules` stage names what is wrong with a rule itself, such as a missing fixture. It had
  only the heading, "the rules themselves:".
- Rules use much less memory on a large project: a file's syntax tree is let go once every rule has seen the
  file, where all of them were kept until the run ended. Over 2,000 files with one such rule, 3.0 GB became
  0.3 GB. Reports are the same. The rules now take turns on each file. A rule that needs another rule to have
  finished the whole project first no longer works; one that gathers state of its own does.

## 0.13.1 - 2026-12-23

- Fixed: `bun check` failed inside this package (`no exported member 'Node'`) in a project that declares
  TypeScript 7.
- Fixed: a rule with `ast: true` stopped the run where TypeScript 7 is installed above the project, as in a
  workspace. It parses with oxc there too. TypeScript 7 cannot be the parser, and `[rules] parser = "typescript"`
  now says so. The peer range for `typescript` is `>=5.0.0 <6.1.0`, what the parser can use.
- The `TSESTree` types ship with this package, in one file that imports nothing. `@typescript-eslint/types` is no
  longer a dependency. Rules need no change, except one that calls `ctx.ast().raw.tsNode(node)`: it returns
  `unknown` now, so add `as ts.Node | undefined`.

## 0.13.0 - 2026-12-23

Update if you run the gate locally: 0.12.1 and before could say "this exact state passed" after a change it had
not tested. CI and `--no-cache` were not affected. If you copied the samples `no-large-files`, `privacy-guard`,
`zone-matrix` or `stale-todos`, copy them again. New and off until you turn them on: test classes, the
`fail-first` stage and a merge gate for reviews. New and on: a warning for slow spec files.

### Fixed: runs that were skipped and should not have been

- Fixed: a local run could say "this exact state passed" when only what is staged had changed, not the files.
- Fixed: where done.toml is below the repository's top (a package in a monorepo), a local run could say "this
  exact state passed" of code that fails. Three ways led there. After a pass with uncommitted changes, a second
  edit to a file that was already changed or untracked was not seen. On the same commit, a pass of one project
  counted for another in the repository. And in a folder that git ignores, no edit was seen. All of the
  repository now counts, an install above the project too; a project in an ignored folder is not skipped.
  `--no-cache` and CI were not affected.
- Fixed: in 0.12.1 and before, a local run could also say "this exact state passed" after an edit in a package
  that was linked from outside the repository, or from an ignored folder of it (`bun link`, `link:`). With such a
  link in a node_modules of the project or its workspace, no run is skipped any more. The same went for a file in
  the place of a submodule, and for files in a submodule that is not checked out.
- Fixed: a local run could also say "this exact state passed" after an edit in a repository inside this one that
  is no submodule, in a submodule whose changes git is told to ignore, or behind a link. A repository with a link
  to a directory outside it, or to an ignored one, is not skipped any more.
- Fixed: after a pass, a change to a spec that git ignores did not count as a change, so the next local run
  said "this exact state passed" without running it.
- Fixed: a local run crashed (`EISDIR`) in a repository with an untracked link to a directory, or an untracked
  repository inside it.

### Fixed: `[cache] specs = true`

- Fixed: with `[cache] specs = true`, in every version that has it, an import of a file the cache does not
  watch was passed over, so a change there did not run the spec: a file git ignores, one behind a link, in a
  submodule, or beside a project below its repository's top. Such a spec now runs every time, or, where a link
  leads to a file of the project, when that file changes. That holds for a workspace or linked package imported
  by name too. A lockfile above the project counts, and so do a tsconfig in a folder of it and what a tsconfig
  extends.
- Fixed: with `[cache] specs = true`, the `test` stage never ran a spec that git ignores, though
  `bun test` does, so one that failed was not reported. Such a spec now runs every time.
- With `[cache] specs = true`, `test` fails if Bun ran fewer spec files than it was given.
- With `[cache] specs = true`, the `test` stage no longer runs a spec that `bun test` does not find by itself: one
  in a dot directory, outside `[test] root`, or in `pathIgnorePatterns`.
- Fixed: with `[cache] specs = true`, a cut-off file of passes stopped the `test` stage with a `SyntaxError`. It
  now counts as no passes.
- With `[cache] specs = true`, the `test` stage says so when a test preload it cannot follow makes every spec run.

### Test classes, fail-first and slow files

- Test classes: `[tests.unit]`, `[tests.integration]` and `[tests.e2e]` in done.toml each become a
  stage of their own in place of `test`, and every spec file must be in exactly one. Off until one is
  configured.
- New built-in rule `no-spawn-in-unit-tests`, on once `[tests.unit]` is configured. A name the spec
  declares itself, also as a namespace, is not taken for the global. A rule of your own can set `testClass` to
  see one class's specs only.
- With test classes, the stages for `integration` and `e2e` load `am-i-done/tmp/preload` strictly, hold their
  specs to `no-raw-temp` whatever `[rules]` says, and fail on a process still running after `bun test` exits.
  `unit` warns of such a process.
- New option `io_fence = true` under `[tests.unit]`: a unit spec that starts a process or a worker, or opens a
  socket, throws, also through a helper or a dependency.
- With classes configured, a stage that names `test` in `after` or `before` waits for, or goes before,
  every one of them. A project's own stage with the id `test` keeps the name.
- `options.testClasses` tells a stage function which test classes the run includes. `fail-first` judges only
  their specs, and names each changed spec it left alone.
- New opt-in stage `fail-first`: reports a test the change adds that already passes on the base ref.
  Turn it on with `[stages.fail-first] enabled = true`. In CI it needs the history: set
  `fetch-depth: 0` on `actions/checkout`. Until it is on, `pre-push` and `ci` runs list it as left out.
- `fail-first` takes for a spec what Bun does: `a.Test.ts` is one, `a.spec.mtsx` is not.
- A spec file that takes longer than 8 s is named in a warning, on by default. `[tests] slow_file_ms` in done.toml
  sets the time and 0 turns it off; each test class has its own. Not in CI, nor on an overloaded machine.

### Reviews

- New agent skill `am-i-done-doctor`: it reviews how a repository decides that work is finished, and
  recommends what is worth adopting. `init --skill` installs it. The bootstrap guide has a new section
  on checking an existing setup by hand.
- New command `am-i-done review-status <pr>`: whether a pull request may merge. It needs a passing review of
  the head, the checks in `[review] checks`, no open threads and an up-to-date branch. A review recorded as
  `NO_VERDICT`, because the reviewer failed, allows nothing and is not a change request.
- `review-status` counts each reviewer's last review: a record can say `**Reviewer:** <name>`, and one reviewer's
  pass no longer covers another's change request, nor does a pass of an earlier commit. A verdict that is not a
  record (`Verdict: ...` in a comment written by hand) is no longer passed over: it blocks until it is settled.
- `init --review-gate` installs a workflow that sets the verdict as the `review-status` commit status, for
  pull requests into the default branch. It does without `pull_request_target`, which GitHub blocks in public
  repositories.

### Samples, and stages of your own

- Fixed: before `git commit -a`, `-p` or `-- <path>`, the `no-large-files` and `privacy-guard` samples checked
  what was staged before the command, not what it commits, so a large file or your account name went through. If
  you copied one, copy it again; the new copies need this version of `am-i-done`. `no-large-files` also goes by the
  staged `.gitattributes`, not one that is changed and not staged.
- New stage option `indexFile`: the index a git hook's commit is made from. A stage of your own that reads the
  index before a commit has the same mistake until it uses it.
- Four samples passed what they should report, in a project that is not at the top of its repository or with
  some git settings. If you copied `no-large-files`, `privacy-guard`, `zone-matrix` or `stale-todos`, copy it again:
  - `no-large-files` passed every commit in such a project. It now checks the staged files under the project.
  - `zone-matrix` did not see changes to tracked files in such a project. In any project it did not see a
    changed file with non-ASCII letters in its name.
  - `privacy-guard` checks the whole commit, files outside the project too, and reports those as `../file`.
    With `diff.relative` set in git it had left them out. In any project it missed an added line that
    starts with `++ `, and could name the wrong file when a name had non-ASCII letters.
  - With `color.ui = always` (or `color.grep`) in git's configuration, `privacy-guard` found nothing outside a
    pre-commit run, and `stale-todos` found nothing at all.
  - With `grep.column` set, `stale-todos` missed a TODO on a line of a `/** */` comment.
  - `privacy-guard` reads a file that has a `textconv` filter as it is, not as the filter shows it, and gives the
    right line numbers with `diff.interHunkContext` set.
- New sample stage `conflict-markers`: fails when a merge conflict marker is left in any tracked text file, such as
  Markdown, YAML or a lockfile. It finds one that a formatter has indented, put in a quote or spaced out, which
  `git diff --check` does not.
- Sample rules report less that is not a mistake. `no-process-kill` leaves alone a signal through the handle
  of a child you started, and a process ending itself. `test-timeouts` leaves alone the pause between
  polls. `no-silent-default` leaves alone `?? []` returned from a `flatMap` callback.
- The `orphans` and `zone-matrix` samples read `.ts` files as TypeScript, not TSX. `orphans` crashed on
  a generic arrow function (`<T>() => ...`), and `zone-matrix` left the file's imports out. `orphans`
  also exports `orphansStage(entryGlobs)`.
- The `specs-ran` sample finds spec files in any case, as `bun test` does (`a.Test.ts`).

### Everything else

- The imports of a file that starts with a `#!` line are read. They were silently left out, so
  `no-import-cycles`, rules of `type: "import"` and the spec cache can report or rerun more than before.
  The `orphans` and `zone-matrix` samples have the same fix.
- A rule sees the same tree from both parsers in three more places. With oxc, a mapped type without `readonly` had
  `readonly: null` where TypeScript leaves it out, and `asserts x` and a template with an invalid escape had
  no value where TypeScript has `null` (`typeAnnotation`, `cooked`).
- `am-i-done --list` marks a stage that does not run in CI, or runs only there (`skipped in ci`,
  `skipped in sh, ai`).
- The `am-i-done` script that `init` adds uses `--no-summary`, not `--silent`, so a stale `bun.lock`
  says why it failed.
- A gate killed with SIGKILL as it starts its first stage command is much less likely to leave that
  command running.

## 0.12.1 - 2026-12-21

- New built-in rule `no-return-before-cleanup`: a promise returned without `await` from an async
  function with a `using` or a `try`/`finally`, whose cleanup would run too early.

## 0.12.0 - 2026-12-19

- `doing-it-wrong --timings` prints each rule's time. A rule slower than `[rules] slowRuleMs` is named,
  and does not fail the run.
- Parsed imports are cached between runs.
- New sample rule: `no-silent-default`.
- The bootstrap guide covers Zod schemas in a `types` package, and the agent workflow around the gate.

## 0.11.0 - 2026-12-19

- New built-in stages `bun-lint` and `bun-fmt`, on when `bunfig.toml` has `[lint]` or `[fmt]`.
- Bun 1.5 is supported. 1.4.5 is still the oldest.
- `no-as-any` accepts an `eslint-disable-next-line` that gives a reason.
- New samples: the `no-local-time-getters` rule and the `zone-matrix` stage.

## 0.10.3 - 2026-11-28

- A function stage no longer gets back from `.env` what `strip_env` removed.
- The logged command is the one that runs, after `ci`, `ai` and `sh` have changed its arguments.

## 0.10.2 - 2026-11-28

- `lint` only checks before a push, as it does before a commit.
- `doing-it-wrong <path>` fails on a path that does not exist, not on one with nothing to check.

## 0.10.1 - 2026-11-28

- The rule engine takes about half the time on a large tree.

## 0.10.0 - 2026-11-28

- Every stage's environment has `AM_I_DONE_RUN_ID` and `AM_I_DONE_WHOLE`.
- `[stages] modes` sets a built-in stage's modes.

## 0.9.0 - 2026-11-28

- `testRule` is exported, for testing a rule in a spec.
- A rule file that does not load fails the run, and the other rules still run.
- With TypeScript 7 or later, rules parse with oxc.
- `no-raw-temp` no longer flags paths that create nothing.
- The package ships `samples/` and `docs/`.

## 0.8.0 - 2026-11-28

- `no-as-any` accepts a `biome-ignore` that gives a reason.
- `test-uses-bun-test` accepts a project's own wrapper, and Playwright.
- `no-empty-catch` ignores comments and strings.

## 0.7.2 - 2026-11-28

- The built-in rules pass their own fixtures when a project sets `require_issue = false`.
- New guide: `docs/bootstrap.md`, on setting a project up.

## 0.7.1 - 2026-11-28

- A `[[suppression.waive]]` without `match` covers the whole file.
- The built-in rules pass their own fixtures when a project narrows `[rules] include`.

## 0.7.0 - 2026-11-28

- `ctx.ast(path)` gives a rule another loaded file's syntax tree.

## 0.6.0 - 2026-11-28

- `[[suppression.waive]]` in `done.toml` waives a rule for a file that cannot carry a comment.

## 0.5.0 - 2026-11-28

- The package type-checks in a project with any module resolution.
- `--skip <stage>` leaves a stage out of one run.
- `--only` and `--from` can run function stages.

## 0.4.2 - 2026-11-28

- `no-raw-temp` flags a `/tmp` path only where something is made there.

## 0.4.1 - 2026-11-28

- `shell-injection` no longer flags `db.exec` and `regex.exec`.

## 0.4.0 - 2026-11-28

- `samples/`: rules and stages to copy into a project.
- A fixture can be a directory, for a rule that looks across files.

## 0.3.1 - 2026-11-28

- Fixes on Linux for the sweep of temp directories left by killed processes.

## 0.3.0 - 2026-11-28

- First release: the stage runner, the rule engine with its built-in rules, the local skip, the spec
  cache, `am-i-done/tmp` and `init`.
