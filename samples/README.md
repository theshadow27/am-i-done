# Samples

Rules and stages to copy into a project. None is on by default. Each one catches a mistake that
real projects (and the agents working in them) make, and each top comment says why it matters and
what it deliberately leaves alone.

To use one, copy it into your project's rules or stages directory (`scripts/rules/` and
`scripts/stages/` by default; see `[rules] dirs` and `[stages] dirs` in `done.toml`). A rule's
fixtures go with it, into `fixtures/` beside it: they run on every `doing-it-wrong` run, so a
change that breaks the rule fails there first. Most samples have a constant near the top to edit
(a cap, a list of globs, an allow-list).

They are held to the built-ins' bar: `samples.spec.ts` runs every rule's fixtures under both
parsers, and every line of every sample is covered. More ideas, not yet written, are in
[docs/ideas.md](../docs/ideas.md).

## Rules

### Tests that pass without testing anything

| Rule                                                               | Catches                                                                                                                                                                                                                             |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [test-unguarded-narrowing](rules/test-unguarded-narrowing.rule.ts) | `if (r.kind === "ok") { expect(...) }` with no `else` and no earlier assertion on `r.kind`: when the guard is false, nothing is asserted. Guards in loops, iteration callbacks and on `process`/`Bun`/`import.meta` are left alone. |
| [test-filtered-assertion](rules/test-filtered-assertion.rule.ts)   | `expect(xs.filter(bad)).toHaveLength(0)` (or `.toEqual([])`), which cannot fail for items the filter does not match.                                                                                                                |
| [test-empty-catch](rules/test-empty-catch.rule.ts)                 | A `catch` inside a `test`/`it` callback with no `expect` and no rethrow, so the test passes when the code throws. Hooks and helpers are left alone.                                                                                 |

### Test timing and isolation

| Rule                                                           | Catches                                                                                                                                          |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| [no-per-test-timeout](rules/no-per-test-timeout.rule.ts)       | A third argument to `test()`/`it()` (a timeout, `retry`, `repeats`), chained forms included, which hides slowness and flakiness.                 |
| [test-timeouts](rules/test-timeouts.rule.ts)                   | A literal delay in a spec, `setTimeout(fn, 500)` or `Bun.sleep(100)`, which races the code under test.                                           |
| [no-hardcoded-test-port](rules/no-hardcoded-test-port.rule.ts) | A fixed port in a spec's server (literal, or a port-named variable later passed to `serve`/`listen`), which breaks parallel runs. Use `port: 0`. |

### Correctness

| Rule                                                                 | Catches                                                                                                                                                    |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [no-error-message-sniffing](rules/no-error-message-sniffing.rule.ts) | Branching on `err.message.includes(...)` and kin. Displaying the message is fine.                                                                          |
| [exhaustive-switch-throws](rules/exhaustive-switch-throws.rule.ts)   | `default: x satisfies never` with no runtime `throw`, so a value from outside the types falls through silently.                                            |
| [derive-union-from-const](rules/derive-union-from-const.rule.ts)     | A string-literal union (type alias, field, parameter) repeating an `as const` (or `as const satisfies`) array in the same file. Use `(typeof XS)[number]`. |
| [no-process-env-reassign](rules/no-process-env-reassign.rule.ts)     | `process.env = {...}` or `defineProperty(process, "env")`, which replaces Bun's live env object.                                                           |
| [no-local-time-getters](rules/no-local-time-getters.rule.ts)         | In server code, `getMonth()`/`getHours()` and kin, `new Date(y, m, d)`, and `toLocaleDateString()` with no `timeZone`, which read the host's zone.         |
| [no-silent-default](rules/no-silent-default.rule.ts)                 | `?? 0`, `\|\| 0`, `?? false`, `?? []` and `?? ""` when the result is added, compared or returned, which turns unread into a plausible value.               |

`no-silent-default` is noisy wherever a zero default is the norm (counters, UI state, optional config). Copy it into a project that computes reported numbers: metrics, billing and aggregation. When the fallback is the contract, write `// default-ok: <reason>` on the expression's start line, the operator line, or the fallback line, or on the line immediately above one of those when nothing but whitespace comes before `//`. Only that single-line form counts; a `/* default-ok: ... */` block does not. A trailing marker does not cover the next line, and a bare `// default-ok:` with no reason still flags. The marker records that decision.

### Architecture (rules that look across files)

| Rule                                                                                 | Catches                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [package-graph](rules/package-graph.rule.ts)                                         | A workspace package importing one its allow-list does not name, and a package the allow-list does not mention.                                                                                                                                                          |
| [workspace-dependencies](rules/workspace-dependencies.rule.ts)                       | An import its package.json does not declare (dev dependencies for specs and scripts only), and a declared dependency nothing imports (skips `#`, `@/`, `~` specifiers; `*.config.*` files are support; no unused report when none of the package's sources are loaded). |
| [no-cross-package-relative-imports](rules/no-cross-package-relative-imports.rule.ts) | A relative import (`../../api/src/x.ts`) that leaves its package. Import the package by name.                                                                                                                                                                           |
| [client-stays-browser-safe](rules/client-stays-browser-safe.rule.ts)                 | Browser code (script files only) importing `node:*`, `bun:*` or a bare Node built-in such as `fs`, `path`, `crypto` (not `events`, `url`, `util`, `buffer`), or reading `process.env`.                                                                                  |

### The machine, the repo, and agents

| Rule                                               | Catches                                                                                                                                                                                                    |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [no-home-paths](rules/no-home-paths.rule.ts)       | `homedir()`, `process.env.HOME` or `Bun.env.HOME` (also destructured; USERPROFILE too), and literal `~/`, `/Users/<name>` or `/home/<name>` paths; `~/` module aliases are fine.                           |
| [no-process-kill](rules/no-process-kill.rule.ts)   | `pkill`, `killall`, `kill -9` and literal `.kill(pid, 9)`/`.kill(pid, "SIGKILL")` in code, scripts and docs, which end processes that are not yours. Fine: "never use pkill", and `child.kill("SIGKILL")`. |
| [no-org-names](rules/no-org-names.rule.ts)         | Names of real organisations or customers, from a list you edit. Tests and docs use `example.com` and "Example Corp".                                                                                       |
| [no-biome-ignore](rules/no-biome-ignore.rule.ts)   | A `biome-ignore` (or `-all`, `-start`) whose explanation cites no issue.                                                                                                                                   |
| [biome-config-off](rules/biome-config-off.rule.ts) | A Biome rule switched `"off"`, or the linter or a rule group disabled, in biome.json, unless the rule's allow-list names it.                                                                               |
| [no-tsc](rules/no-tsc.rule.ts)                     | `tsc` in package.json scripts or CI workflows, where `bun check` does the job (`bun run tsc` runs your own script and passes).                                                                             |
| [claude-md-size](rules/claude-md-size.rule.ts)     | A CLAUDE.md over a byte cap, since every agent turn loads it.                                                                                                                                              |

## Stages

`specs-ran`, `zero-orphan-process` and `coverage-ratchet` each run the whole suite again on top of the built-in `test` stage, so a project normally picks one of them, or uses them in CI only. With test classes configured, the `integration` and `e2e` stages do what `zero-orphan-process` does.

| Stage                                                      | Does                                                                                                                  |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [lockfile](stages/lockfile.stage.ts)                       | `bun install --frozen-lockfile`: bun.lock matches package.json.                                                       |
| [specs-ran](stages/specs-ran.stage.ts)                     | Fails when `bun test` exits 0 but a spec file on disk registered no test (empty, commented out, `describe` only).     |
| [zero-orphan-process](stages/zero-orphan-process.stage.ts) | Fails when a process a spec started is still running after `bun test` exits, and ends it.                             |
| [orphans](stages/orphans.stage.ts)                         | Fails on a source module no entry point reaches. A spec alone keeps nothing alive; an empty graph fails.              |
| [coverage-ratchet](stages/coverage-ratchet.stage.ts)       | Per-file line and function floors in a committed `coverage-floor.json`; `-- --update` raises them, never lowers them. |
| [privacy-guard](stages/privacy-guard.stage.ts)             | Fails when your account name or home directory is in the tree (added lines only, before a commit); not in CI.         |
| [no-large-files](stages/no-large-files.stage.ts)           | Fails on a file over a size cap, or a binary type, that is not stored with Git LFS.                                   |
| [conflict-markers](stages/conflict-markers.stage.ts)       | Fails on a merge conflict marker left in any tracked text file, also where a formatter has moved it.                  |
| [stale-todos](stages/stale-todos.stage.ts)                 | In CI, fails on a `TODO(#123)` or waiver whose issue is closed, with one batched GitHub query.                        |
| [zone-matrix](stages/zone-matrix.stage.ts)                 | When date code changed, runs the unit specs that import it once per `TZ` in a list; any zone failing fails.           |
