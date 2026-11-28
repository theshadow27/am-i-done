# Ideas

Rules and stages that are worth writing but are not samples yet, and runner features am-i-done
does not have. Each came out of a gate that was run for real; none is speculative. A sample of one
is welcome: see [samples/README.md](../samples/README.md) for what a sample must have.

## Rules

### Tests

- **test-trivial-bound**: `expect(n).toBeLessThanOrEqual(1)` and its kin pass when the code never
  ran (`n` is 0). The bound should be the value, or a range that excludes the empty case.
- **no-bare-mock-module**: in Bun, `mock.module()` replaces a module for the rest of the process,
  not the test, so one spec's mock leaks into every spec after it. Inject the dependency instead.
- **spec-no-signal-listeners**: a spec that registers `process.on("SIGINT")` (or `SIGTERM`) leaves
  the listener installed for the whole run, and can swallow the runner's own Ctrl-C.
- **spec-no-tree-glob**: a unit spec that globs or `readdir`s the source tree depends on every file
  in it, so unrelated changes fail it, and it is slow. Pass it the files it needs.
- **no-git-in-tests**: a spec that runs `git`, directly or through a wrapper it imports. Under a
  git hook, `GIT_DIR` and `GIT_INDEX_FILE` point into the repo being committed, and an inherited
  environment makes the spec's git act on it. Follow wrappers across files to find the indirect
  calls.
- **spec-git-env-spread**: the narrower form: `spawn(["git", ...], { env: { ...process.env } })`
  in a spec, which inherits exactly those variables.

### Correctness

- **named-timeouts**: a numeric literal as the delay of `setTimeout`, `setInterval`,
  `AbortSignal.timeout`, or a `{ timeout }` option in production code. Name it, so it can be found
  and tuned. Normalise literals (`1_000`, `0x3e8`) before comparing, and exempt `0`.
- **timer-callback-error-boundary**: a `setTimeout`/`setInterval` callback that can throw, which
  becomes an uncaught exception far from its cause. Wrap the body, or route errors to a handler.
- **use-injected-clock**: `Date.now()` or `new Date()` in a module that already receives a clock,
  which makes it untestable at a fixed time. Gate the rule on the file importing the clock type.
- **no-utc-date-slice** and **no-local-time-getters**: `date.toISOString().slice(0, 10)` is the UTC
  day, not the local one; `getHours()` and kin are the server's zone, not the user's. Both are
  correct somewhere and wrong in most places they appear.
- **env-keys-known**: every environment key the code reads is declared in one catalogue file, so a
  typo is a rule violation, not an `undefined` at runtime. A cross-file check against that file.
- **no-reexport-shim**: re-exports (`export * from`, `export { x } from`, import-then-export) outside
  a package's entry point leave two paths to one symbol and hide where it lives. Read the entry
  points from package.json `exports`.
- **spawn-explicit-env**: a child spawned without an explicit `env` inherits the parent's
  environment as it was at startup in some runtimes, not as it is now. Always pass one.
- **no-bare-migration-catch**: a `try`/`catch` around `ALTER TABLE ... ADD COLUMN` that swallows
  every error, not just "column exists", hides a migration that failed for another reason.

### Architecture and config

- **run-purity**: files under chosen directories may not import I/O modules or call `Date.now`,
  `Math.random`, `fetch`, or read the environment, so they stay deterministic and testable without
  setup. Validate the configured directories exist, so a typo does not exempt everything.
- **dockerfile-copies-workspaces**: a Dockerfile that `COPY`s workspace packages one by one drifts
  from package.json `workspaces`: a new package builds locally and is missing from the image.
  Cross-checks a non-TS file against package.json and the import graph.
- **tools-is-a-leaf**: nothing outside `scripts/` (or `tools/`) imports from it, so build and
  maintenance code never ends up in production.
- **package-size** and **package-count**: caps on lines per package and packages per workspace,
  reported on the cap's own line in its config, so raising one is a reviewed change.
- **file-size**: a line cap per source file.
- **agent-call-model**: a brief under `.claude/` that launches a subagent without naming its model,
  which then inherits the session's (usually the most expensive) model.
- **agent-no-foreign-checkout**: an agent definition with shell access must say not to `git
  checkout`, `switch`, `reset` or `stash` in a checkout it does not own. Parse the frontmatter; no
  `tools:` list means every tool.
- **placeholder-values**: `"Unknown"`, `"N/A"` or `"TBD"` written as data, which hides a failed
  lookup as a value.
- **apt-pins**: `apt-get install` in a Dockerfile without pinned versions.
- **fixture-redacted**: committed fixtures and recordings that contain bearer tokens, session
  cookies or API keys.

## Stages

- **test-changed**: on pre-push, `bun test --changed=<merge-base>`; warn when it ran zero tests,
  since a worker or a dynamic import is invisible to the change tracer.
- **zone-matrix**: run the specs that reach changed date code under several `TZ` values. Select
  specs by walking the import graph back from the changed files, and fit them to a time budget
  from recorded per-file timings.
- **test-timing-budget**: fail a spec file over a time budget when run alone (median of three when
  close), reusing in-suite timings so most files are not rerun.
- **timeout-retry-alone**: after the suite, rerun once, alone, a file whose only failures were
  timeouts. One that passes alone is reported as flaky and still fails the run.
- **e2e-with-tools**: an end-to-end stage that checks its external binaries first and fails, never
  skips, when one is missing; runs from its own directory so its own bunfig applies; runs serially.
- **shellcheck**: over the repo's shell scripts and hooks; a missing shellcheck is a failure.
- **generated-drift**: regenerate generated code and fail if it differs, before the type check, so
  stale output fails early and clearly.
- **bundle-check**: build, then check the bundle for missing modules and size. `writes` and `reads`
  order it against the stages that use the output.
- **examples-parse**: every file in `examples/` parses (or imports), and an empty directory fails
  instead of passing by checking nothing.
- **shadowed-exports**: a symbol exported from two files, one of which nothing imports: a revert
  left a stale copy that still compiles.
- **cycle-baseline**: package-level import cycles against a committed baseline, so existing cycles
  can be paid down while new ones fail.

## Runner features

- **A host-wide lease** for heavy stages, so the test suites of several worktrees (or agents) on one
  machine queue instead of starving each other.
- **A pass stamp**: the gate records the tree hash, Bun version and OS it passed on, and pushes it
  with the commit, so CI can skip the job when the pushed head already passed the same gate.
- **Staged-file tiers** for hooks: a commit that touches only docs skips the gate, only config runs
  the static stages, source runs everything that commit mode runs.
- **Pre-commit judges what is staged.** Today a pre-commit run checks the working tree, so a file
  whose fix is unstaged (or a partial `git add -p`) passes the hook and fails CI. Checking the index
  means materialising it (a temporary worktree, or `git stash --keep-index` with care) before the
  static stages run.
- **Cache key extras**: let a project add inputs to the local pass cache's key, such as the
  `origin/main` commit, so a pass is not reused after the base branch moves under it.
- **Status on a cache hit**: a cached pass still prints what a run would have warned about outside
  the stages (uncommitted or unpushed work, a branch behind its base).
- **A temp-file sweep command** (`am-i-done tmp --sweep`) for roots left by killed processes, which
  today are swept only when the next process makes its own.
- **A unit-test I/O fence**: a preload that makes unit specs throw on reading committed data or
  writing into the repo, so a unit spec cannot quietly become an integration spec.
