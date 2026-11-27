# am-i-done

A definition-of-done gate for Bun projects: a stage runner (`am-i-done`) and a rule engine
(`doing-it-wrong`), plus `am-i-done/tmp`. Bun only; ships TypeScript source, no build.

## Done means

`bun run am-i-done` passes. It runs this package on itself: bun-version, lint (Biome), the rules,
`bun check`, and `bun test --coverage` with a 100% line and function threshold (`bunfig.toml`).
Nothing is left uncovered or excluded to reach it; if a line cannot be covered, restructure it.

## Layout

- `src/runner.ts`: runs a plan of stages: deadlines, rerun policy, `warnUntil`, output guard.
- `src/scheduler.ts`: pure; dependencies, path conflicts, core budget.
- `src/spawn.ts`: children in their own process groups, output to unlinked files.
- `src/stages/`: autoload (`load.ts`), derived order (`order.ts`), built-ins (`builtin/*.stage.ts`).
- `src/engine/`: rule DSL (`rule.ts`), dispatch and suppression (`evaluate.ts`, `suppress.ts`),
  lexer (`mask.ts`), fixtures, liveness and the run (`engine.ts`), report.
- `src/rules/`: built-in rules; `src/rules/fixtures/` their fixtures.
- `src/cache.ts`: the local skip. `src/tmp.ts`, `src/tmp-preload.ts`: the temp-file helper.
- `src/cli/`: the commands; `bin/` the two-line entry points.
- `templates/`: what `am-i-done init` copies.

## Conventions

- `tsconfig.json` is as strict as TypeScript gets (`exactOptionalPropertyTypes`,
  `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`): consumers type-check this
  source under their own settings, so it must pass the strictest.
- Every new rule ships fixtures: at least one that fires and one that does not.
- Temp files come from `src/tmp.ts`, including in specs. Never `mkdtemp` or `tmpdir()`.
- Comments say why, not what. No issue numbers or names from other projects.
