# am-i-done

A definition-of-done gate for Bun projects: a stage runner (`am-i-done`) and a rule engine
(`doing-it-wrong`), plus `am-i-done/tmp`. Bun only; ships TypeScript source, no build.

## Done means

`bun run am-i-done` passes. It runs this package on itself: bun-version, bun-lint, bun-fmt, the rules,
`bun check`, and the unit specs, which take about a second. CI adds the integration specs, holds both
together to 100% of lines and functions (`scripts/stages/coverage.stage.ts`), and reports tests that
pass without the change (`fail-first`). `CI=true bun run am-i-done` runs all of that here: do it before
you push. A spec that starts a process, itself or through what it tests, is integration: name it in
done.toml, under both classes. The I/O fence fails it otherwise.
The Biome `lint` stage stays for consumers that still have a `biome.json`; this tree has none.
Nothing is left uncovered to reach it; if a line cannot be covered, restructure it. The two-line `bin/`
files and five sample stages run only in processes of their own, which nothing measures: the stage names them.
`.githooks/` runs it before a commit and before a push, once someone has run
`git config core.hooksPath .githooks` in the clone. Its files are the ones in `templates/hooks/`.

Never loosen the gate to get past it: no skip, exclusion, raised limit or suppression whose reason would not
convince a reviewer. If a rule is wrong, say so and change the rule, with a fixture.

## Review and merge

- One pull request per issue. Other work it turns up goes in the description, and becomes at most one issue. The
  description says what was checked, what was not, and which "Done when" item is not met.
- `bun run review-pr <n> --post` reviews the head commit. A reviewer outside that script is recorded with
  `--from <file> --reviewer <name>`: a verdict in a comment written by hand counts for nothing and blocks the merge.
- Answer each blocking finding with a fix, or with the reason it is wrong in the description, and have the same
  reviewer read it again. Another reviewer's pass does not settle it.
- A finding blocks only when its scenario is plausible in normal use, or an attacker could bring it about on purpose,
  and it says how it comes about. A far-fetched one is declined with the reason, not built for.
- `bun bin/am-i-done.ts review-status <n>` says what is missing. When rounds stop converging it says `decide`: a
  maintainer decides, never the agent that wrote the change.
- Whoever wrote a change does not merge it unreviewed.

## Layout

- `src/runner.ts`: runs a plan of stages: deadlines, rerun policy, `warnUntil`, output guard.
- `src/scheduler.ts`: pure; dependencies, path conflicts, core budget.
- `src/spawn.ts`: children in their own process groups, output to unlinked files, a watchdog.
- `src/stage-process.ts`: where a function stage runs, a `bun` process of its own.
- `src/stages/`: autoload (`load.ts`), derived order (`order.ts`), built-ins (`builtin/*.stage.ts`),
  test class stages (`classes/*.stage.ts`, run by `class-run.ts`, held to `class-hygiene.ts`; config and
  assignment in `src/test-classes.ts`).
- `src/discover-specs.ts`: the spec files `bun test` runs, held to a real run by its spec.
- `src/slow-files.ts`: the warning about slow spec files, from Bun's JUnit report.
- `src/fail-first.ts`: the opt-in `fail-first` stage's work; `src/scratch-tree.ts` its base worktree, `src/junit.ts` Bun's report.
- `src/engine/`: rule DSL (`rule.ts`), dispatch and suppression (`evaluate.ts`, `suppress.ts`),
  lexer (`mask.ts`), syntax trees (`ast.ts`, held to one shape across parsers by `ast.spec.ts` over
  `ast-corpus/`), what names are bound to (`bindings.ts`), import graph (`graph.ts`), parsed-import
  cache (`graph-cache.ts`), fixtures, liveness and the run (`engine.ts`), report.
- `src/rules/`: built-in rules; `src/rules/fixtures/` their fixtures.
- `src/fingerprint.ts`: hashing and git, shared by the caches. `src/cache.ts`: the local skip. `src/spec-cache.ts`: the per-spec cache the `test` stage uses, and
  `src/spec-inputs.ts` the files a spec loads. `src/tmp.ts`, `src/tmp-preload.ts`: the temp-file helper. `src/io-fence.ts`,
  `src/io-fence-preload.ts`: the unit class's I/O fence.
- `src/cli/`: the commands; `bin/` the two-line entry points.
- `src/review/`: the merge gate behind `am-i-done review-status`: what a review comment looks like
  (`record.ts`, which `scripts/review-pr.ts` writes with), the verdict (`evaluate.ts`, pure), and reading
  GitHub (`github.ts`). `.github/workflows/review-status.yml` is the template, byte for byte.
- `templates/`: what `am-i-done init` copies. `templates/skills/` is the doctor skill;
  `src/doctor-skill.spec.ts` holds every path, heading, command and setting it cites to this tree.
- `scripts/rules/`, `scripts/stages/`: this repository's own, not shipped. A sample stage it runs on itself
  is imported from `samples/`, never copied. Every sample rule runs here, except those `done.toml` skips.
- `samples/`: rules and stages to copy; `samples.spec.ts` holds them to their fixtures and loads the
  stages. Samples import only from `am-i-done`. `docs/ideas.md`: the rest.

## Conventions

- `tsconfig.json` is as strict as TypeScript gets (`exactOptionalPropertyTypes`,
  `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`): consumers type-check this
  source under their own settings, so it must pass the strictest.
- Every new rule ships fixtures: at least one that fires and one that does not.
- A parser upgrade that changes the tree fails `ast.spec.ts`; fix the normalizer in `ast.ts` with the
  measured difference, never by loosening the comparison.
- Temp files come from `src/tmp.ts`, including in specs. Never `mkdtemp` or `tmpdir()`.
- A change a user would notice adds a line under `## Unreleased` in `CHANGELOG.md`.
- Comments say why, not what. No issue numbers or names from other projects, in samples too: they
  use `@example/*`, `example.com`, "someone".
