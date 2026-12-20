# am-i-done

A definition-of-done gate for Bun projects: a stage runner (`am-i-done`) and a rule engine
(`doing-it-wrong`), plus `am-i-done/tmp`. Bun only; ships TypeScript source, no build.

## Done means

`bun run am-i-done` passes. It runs this package on itself: bun-version, bun-lint, bun-fmt, the rules,
`bun check`, and `bun test --coverage` with a 100% line and function threshold (`bunfig.toml`).
The Biome `lint` stage stays for consumers that still have a `biome.json`; this tree has none.
Nothing is left uncovered or excluded to reach it; if a line cannot be covered, restructure it.

## Layout

- `src/runner.ts`: runs a plan of stages: deadlines, rerun policy, `warnUntil`, output guard.
- `src/scheduler.ts`: pure; dependencies, path conflicts, core budget.
- `src/spawn.ts`: children in their own process groups, output to unlinked files, a watchdog.
- `src/stage-process.ts`: where a function stage runs, a `bun` process of its own.
- `src/stages/`: autoload (`load.ts`), derived order (`order.ts`), built-ins (`builtin/*.stage.ts`).
- `src/engine/`: rule DSL (`rule.ts`), dispatch and suppression (`evaluate.ts`, `suppress.ts`),
  lexer (`mask.ts`), syntax trees (`ast.ts`, held to one shape across parsers by `ast.spec.ts` over
  `ast-corpus/`), import graph (`graph.ts`), parsed-import cache (`graph-cache.ts`), fixtures,
  liveness and the run (`engine.ts`), report.
- `src/rules/`: built-in rules; `src/rules/fixtures/` their fixtures.
- `src/fingerprint.ts`: hashing and git, shared by the caches. `src/cache.ts`: the local skip. `src/spec-cache.ts`: the per-spec cache the `test` stage uses. `src/tmp.ts`, `src/tmp-preload.ts`: the temp-file helper.
- `src/cli/`: the commands; `bin/` the two-line entry points.
- `src/doctor/`: `am-i-done doctor`, an advisory scan of structured config. Checks live in a typed
  registry; a normal `am-i-done` run never prints doctor output.
- `templates/`: what `am-i-done init` copies.
- `samples/`: rules and stages to copy, not run on this tree; `samples.spec.ts` holds them to their
  fixtures and loads the stages. Samples import only from `am-i-done`. `docs/ideas.md`: the rest.

## Conventions

- `tsconfig.json` is as strict as TypeScript gets (`exactOptionalPropertyTypes`,
  `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`): consumers type-check this
  source under their own settings, so it must pass the strictest.
- Every new rule ships fixtures: at least one that fires and one that does not.
- A parser upgrade that changes the tree fails `ast.spec.ts`; fix the normalizer in `ast.ts` with the
  measured difference, never by loosening the comparison.
- Temp files come from `src/tmp.ts`, including in specs. Never `mkdtemp` or `tmpdir()`.
- Comments say why, not what. No issue numbers or names from other projects, in samples too: they
  use `@example/*`, `example.com`, "someone".

## Agent workflow

- One PR per issue. Work outside the issue belongs in a new issue.
- Review until findings converge; when they stop converging, the orchestrator decides.
- Each finding gets a machine-readable disposition: accept, reject, or defer. `bun run review-pr`
  writes that disposition.
- Bot reviewer comments are input: triage them.
- Shared rules and the gate get an adversarial review.
- Every reviewer brief carries a standing completeness checklist.

`bun run am-i-done doctor` scans this tree's structured configuration for upgrade recommendations.
It is advisory, and a normal `am-i-done` run never prints it.
