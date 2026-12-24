# am-i-done

One command that says whether the work is finished.

```
$ bun run am-i-done
left out: lint (no biome.json)
[1/6] ✓ bun-version (10ms)
[2/6] ✓ bun-lint (9ms)
[3/6] ✓ bun-fmt (6ms)
[4/6] ✓ rules (157ms)
[5/6] ✓ typecheck (130ms)
[6/6] ✓ test (7s)
✅ Done (7s)
```

`am-i-done` is a definition of done for projects where agents write much of the code. It runs every
check the project has (types, lint, its own architecture rules, tests, anything else) in one gate
that a person, a git hook, an agent and CI all run the same way, and it is built to make passing
dishonestly hard: a check that silently stops checking fails, a test that only passes the second
time fails, and an exception to a rule has to say why and cite the issue that tracks it.

It grew out of the gate in [mcp-cli](https://github.com/theshadow27/mcp-cli), and has since been
copied into, and hardened in, more than half a dozen other projects. This package is those copies
merged into one, so they stop drifting apart, and in case it helps someone else.

Bun only (1.4.5 or later), on macOS and Linux: it ends process trees with POSIX process groups.
It ships TypeScript source, so you can read it in `node_modules`. [CHANGELOG.md](CHANGELOG.md) lists
what each release changed.

## Quick start

```sh
bun add -d am-i-done
bunx am-i-done init --hooks
bun run am-i-done
```

`init` writes `done.toml`, an example rule with its fixtures, a `scripts/stages/` folder, two
package.json scripts, a `.gitignore` entry and (with `--hooks`) git hooks. `--skill` adds
[an agent skill](#the-doctor-skill). It never overwrites a file that exists.

The `am-i-done` script it adds is `bun install --frozen-lockfile --no-summary && am-i-done`. A fresh
checkout or worktree has no `node_modules`, so it has no `am-i-done` binary until it installs. With
nothing to install, that install returns in milliseconds. When package.json and `bun.lock` disagree it
fails there, and names the dependency that changed.

## Reviewing a pull request

This repository's own `review-pr` script runs an unshared-priors review: `claude` and `codex` each
see the PR title, body, diff, the text of the issues it links, `CLAUDE.md`, and a standing checklist, never
the author's session and never each other's output. When the diff touches rules, stages, `done.toml`,
workflows or anything in `src/`, they are also asked how the change could weaken the gate.

```sh
bun run review-pr 12
bun run review-pr 12 --post --repo example/repo --reviewers claude,codex
```

The report names the reviewed head SHA, each reviewer's verdict, material issues, and non-blocking
notes, and ends with a machine-readable disposition (`PASS`, `CHANGES_REQUESTED`, or
`NO_VERDICT` when a reviewer crashed and no other found a problem). Exit 0 means
every reviewer returned `PASS` with no material issues. `--post` comments the report on the PR.
Reviewers are told to block on material problems only, to treat nits as non-blocking, to audit the
entire diff and report every material issue in one pass, and to keep comments generic: this is a
public repository. Claude is invoked as `claude --model sonnet -p` with tools disabled. Reviewers
run in an empty temporary directory, and `CLAUDE.md` is read from the target repository's base
branch. Posted failure comments name only the exit status, never raw CLI output.

A review that someone else's agent wrote goes through the same script, so that the merge gate reads it:

```sh
bun run review-pr 12 --from review.md --reviewer someone --material 2 --post
```

It writes the record, and quotes what the text says after `VERDICT: PASS` or `VERDICT: CHANGES_REQUESTED`, which it must
hold once. When the text does not name the pull request's head, say with `--head` which commit it is of, by its full
SHA. A change request needs `--material`, its count of blocking issues. A text that holds your account name or home
directory is refused. Without `--post` it only shows the comment.

## What it runs

Stages, in an order derived from what each declares. The built-ins load where their tool is set up:

| Stage         | Runs                                                                          | When                          |
| ------------- | ----------------------------------------------------------------------------- | ----------------------------- |
| `bun-version` | the running Bun equals `packageManager`                                       | package.json pins `bun@x.y.z` |
| `lint`        | `biome check --write --error-on-warnings` (check only in CI and the hooks)    | there is a `biome.json`       |
| `bun-lint`    | `bun lint --max-warnings 0` (`--fix` locally; check only in CI and the hooks) | bunfig.toml has `[lint]`      |
| `bun-fmt`     | `bun fmt` (writes locally; `--check` in CI and the hooks)                     | bunfig.toml has `[fmt]`       |
| `typecheck`   | `bun check --no-script`                                                       | there is a `tsconfig.json`    |
| `rules`       | the rule engine (below)                                                       | always                        |
| `test`        | `bun test`, or a stage per class (see Test classes)                           | not in `pre-commit`           |
| `fail-first`  | tests the change adds, on the base ref, where they must fail (below)          | opted in; `pre-push`, `ci`    |

A built-in whose tool is missing is left out, and every run says so (`left out: typecheck (no
tsconfig.json)`); one named in `[stages] load` must have its tool. `bun lint` is Bun 1.5; a job
still on 1.4.5 skips `bun-lint`. `lint` stays for a project that still has a `biome.json`.
`bun run am-i-done --list` prints the plan, and marks a stage that a context leaves out (`skipped in ci`).
Modes pick stages: `--pre-commit`, `--pre-push`, `--ci` (the default under CI), or `--mode <name>` for your own. `--ci` does not make the fixers check
only; `CI` or `GITHUB_ACTIONS` in the environment does. A CI system that sets neither needs `CI=true`.
`--only <stage>` and `--from <stage>` rerun part of it; the failure message prints the exact command.
`--skip <stage>` (repeatable) leaves a stage out where it cannot run (a CI job without the data it
needs): such a run is never cached, and says what it left out.

### What makes it strict

- **Deadlines.** Each stage has a time limit (`timeout_seconds`, default 300) and so does the run
  (`deadline_seconds`, default 1200). When one passes, the stage's whole process tree is killed,
  grandchildren included, and the failure says which stage was running. A function stage runs in a
  process of its own, so the same holds for one that blocks.
- **Nothing left running.** Processes a stage leaves behind are ended when it exits, with a warning.
  If the gate itself is killed (a closed terminal, SIGKILL), a watchdog ends what it started.
- **No flakes.** A failing stage is run once more to see whether the failure repeats, and fails
  either way: a test that passes only the second time is a bug, and the message says so.
  `[run] rerun = "pass"` loosens this; `"off"` skips the second run.
- **Clean output.** A stage can declare lines that fail it even when it exits 0 (`failOnOutput`).
  `test` fails on React's act() warnings; `lint` fails on Biome diagnostics `--write` left behind.
  `bun-lint` fails on warnings (`--max-warnings 0`).
- **No silent passes.** Every rule must actually inspect something on a full run (below).
- **Nothing that does not block.** A failing stage or rule fails the run. The one exception is
  `warnUntil: { date: "YYYY-MM-DD", reason: "… (#123)" }`: until that date it reports a warning,
  then it blocks. The date is at most 90 days away, and the reason cites the issue that tracks it.

### Agents

Under an agent harness (Claude Code sets `CLAUDECODE`; any other can set `AM_I_DONE_AI=1`) the console gets one line per stage
and the detail goes to `.am-i-done/run-*.log`, which is deleted when the run passes and named when it
fails. A passing run costs a few lines of context.

### The local skip

A local rerun of a state that passed in the last hour is skipped. The state is HEAD and every
changed or untracked file of the repository that git does not ignore (read from `git status`, so
nothing is written to it), also where done.toml is in a folder of it; every spec `bun test` runs
although git ignores it, Bun's version, the OS and time zone, what `bun install` resolved, every
`.env*` file, the environment and the date. What is staged counts as well, so staging another
version of a file is a change. Any change runs the gate again. Other ignored files are not part of
it, nor is what a link inside a submodule, or another repository inside this one, leads to outside
it: after changing one a stage reads, use `--no-cache`. Never skipped are a run in CI, a project in
a folder that its repository ignores, and a repository with a link to a directory outside it or to
an ignored one. A package linked with `bun link` or `link:` is such a link; one in Bun's own store
is not, since it never changes there. `--no-cache` runs anyway; `[cache] skip = false` turns it off.

### The spec cache (opt-in)

With `[cache] specs = true`, the `test` stage runs only the specs whose inputs changed since they
last passed. A spec's inputs are every project file it or a test preload imports, transitively (JSON
and other data included), the lockfile, `bunfig.toml`, `package.json`, `done.toml` and
`tsconfig*.json` with what it extends (those above the project in its repository too), every `.env*`
file, Bun's version and the environment. A spec is run every time if git ignores it, or if it
imports anything that is no file of the project, no builtin and no installed package: an ignored
file, a package beside the project (also by its name in a workspace), a linked package, one
installed above the repository, a path that does not resolve. The cache cannot see a file a spec
loads in another way (a fixture opened with `fs`, a script it runs, a path worked out at run time),
which is why it is off by default. It never applies in CI, nor when the stage has arguments of its
own, nor when `bunfig.toml` measures coverage, which needs the whole suite.

### Test classes (opt-in)

Unit specs, specs that run real processes, and end-to-end flows differ in speed and in what they may
touch. Mixed in one suite, the slow ones slow every local run. Name them in done.toml and each class
becomes a stage of its own, in place of `test`:

```toml
[tests.unit]
files = ["src/**"]                 # spec files only: a helper these globs match is ignored
exclude = ["**/*.int.spec.ts"]     # what another class claims
[tests.unit.rules.no-spawn-in-unit-tests]
helpers = ["src/testing/run.ts", "execa"]  # what else starts processes: files, globs, packages

[tests.integration]
files = ["**/*.int.spec.ts"]

[tests.e2e]
files = ["e2e/**"]
timeout_seconds = 1200
```

| Class         | Runs                                   | `timeout_seconds` (stage) | `test_timeout_ms` (each test) |
| ------------- | -------------------------------------- | ------------------------- | ----------------------------- |
| `unit`        | in every mode, pre-commit included     | 60                        | 5000                          |
| `integration` | in CI, or locally `--only integration` | 300                       | 30000                         |
| `e2e`         | in CI, or locally `--only e2e`         | 900                       | 120000                        |

A run that leaves a class out says so (`left out: integration (…)`). `[stages.modes]` changes when a
class runs, and `[stages] skip`, with its reason, turns one off; `load` and `recommended` do not
affect them. With only `integration` or `e2e` configured, the local modes run no specs at all.

A stage that names `test` in `after` or `before` means every class, unless the project has a `test`
stage of its own, which keeps the name. In a project stage that replaces a class it means the classes
before it, or after it, in the order of the table.

- **Nothing goes untested unnoticed.** Every spec file must be in exactly one class. A spec in none or
  in two, a class that matches no spec, and a run in which Bun ran fewer files than it was given each
  fail, whichever class is running. The spec files are the ones a bare `bun test` runs: one
  `.gitignore` hides counts, and one in a dot directory, or kept out by bunfig.toml's `[test] root`
  or `pathIgnorePatterns` (another runner's), does not.
- **`no-spawn-in-unit-tests`** flags a unit spec that takes hold of `Bun.spawn`, `Bun.spawnSync`,
  `Bun.$` or `node:child_process`, or runs `new Worker`, through aliases and namespace imports too.
  It reads the spec, not what the spec imports: name your own process helpers in `helpers`, a file by
  its path with the extension, a package by its name. A glob matches a file in `node_modules` only if
  it says `node_modules`. An entry that is none of these fails. Like every rule it does not see a file
  git ignores, and it does not follow a parameter
  (`({ spawn } = Bun) => …`, `import("bun").then((m) => m.spawn())`). A spy counts as replaced wherever
  its `mockImplementation` is written, also where nothing calls it, or only after the spawn.
- **A rule for one class.** Any rule of yours can set `testClass: "unit"` to see only that class's
  specs. It fails to load if the class is not configured.
- **The spec cache** applies to `unit` only. Integration and e2e specs run things they do not import.

**What integration and e2e specs are held to.** They make real directories and start real processes,
so they are the ones that leave them behind. Their stages fail on:

- **A temp directory that outlives its scope.** The stage loads `am-i-done/tmp/preload` with
  `AM_I_DONE_TMP_STRICT=1`; your bunfig.toml need not.
- **A temp file made by hand.** `no-raw-temp` runs over these specs whatever `[rules]` skips, excludes
  or turns off, because the strict preload sees only what goes through the helper. A suppression that
  gives its reason still counts. A spec git ignores runs, but no rule reads it.
- **A process still running a second after `bun test` exits.** The failure names it, and it is ended.
  The stage looks only at the process group its own `bun test` leads. An orphan handed to pid 1 stays
  in that group, and nothing from outside can be in it. A process that leaves the group on purpose
  (`detached: true`, `setsid`) is not seen. In a unit class a leftover is a warning.

**The unit I/O fence.** `no-spawn-in-unit-tests` reads the spec; `io_fence = true` under
`[tests.unit]` also catches what a spec does through its helpers, a dynamic import or a dependency.
Starting a process or a worker, `fetch`, `WebSocket`, and opening or listening on a socket (Bun's own
API and `node:net`, `tls`, `http`, `https`, `http2`, `dgram`) throw, and the message says what to do.
A spec can still replace any of them with a mock. The file system is not fenced. Bun does not let
`Bun.fetch`, `fetch.preconnect` or `new Bun.$.Shell()` be replaced, and its database and S3 clients
open sockets out of reach, so those get through.

**Coverage across classes.** Bun holds `coverageThreshold` against each file, in each `bun test`
process, and nothing adds the processes up. So:

- With `coverage = true` in bunfig.toml every class is measured alone. When every class passes, no
  file is below the threshold; but a file that two classes cover only between them fails both, and the
  failure says that it is the threshold, held against one class.
- To hold only some classes to it, leave `coverage` out of bunfig.toml and set `coverage = true` on
  those classes in done.toml. A file that only an unmeasured class loads is then held to nothing, and
  every measured run warns of it.
- A preload from a copy of this package linked from outside `node_modules` counts as a file to cover.
  An installed one does not.
- Where Bun writes a report (`coverageReporter = ["lcov"]`) and more than one class is measured, each
  writes its own: `coverage/unit/lcov.info`. A `coverageDir` in bunfig.toml overrides that, and each
  class then writes over the one before.
- To hold the classes to a threshold together, leave `coverageThreshold` out of bunfig.toml and add the
  reports up in a stage after them. This repository does: `scripts/stages/coverage.stage.ts`.
- A local run that leaves a class out has not measured the files only that class loads.

### Slow spec files

A spec file that takes longer than `slow_file_ms` is named in a warning, slowest first and at most
five, with its time. It never fails the run. Split the file, share its setup between tests, or move it
to the integration class.

```toml
[tests]
slow_file_ms = 8000   # the `test` stage; 0 turns the warning off, in every class too

[tests.integration]
files = ["**/*.int.spec.ts"]
slow_file_ms = 40000  # each class has its own: 8000 in unit, 40000 in integration, 120000 in e2e
```

- The time is the file's own, by the clock: loading it, its hooks and its tests. It comes from Bun's
  JUnit report, which the stage asks for in a temp file; what `bun test` prints stays the same.
- There is no warning in CI, where machines are slower and vary, nor after a failed run. When more is
  waiting for the processor than it has cores, the same line goes to the run's log only.
- Where bunfig.toml (`[test.reporter] junit`) or the stage's arguments already ask for a JUnit report,
  that one is read, and nothing is added. With another `--reporter` in the stage's arguments there are
  no times, so no warning.
- A `test` stage of your own whose `command` is a string is not timed. To add an argument, keep the
  built-in's command and set `args`.
- A spec the spec cache skips takes no time, and is not named.

### Fail first (opt-in)

A test written for a change should fail without it. One that already passes on the base ref tests
something that was true before, and tells the reviewer nothing about the change.

```toml
[stages.fail-first]
enabled = true
base = "origin/main" # compared through the merge-base
mode = "report"      # a test that passes there is a warning; "fail": it fails the stage
```

The stage checks the merge-base out in scratch git worktrees (a second one only where a test passes in
the first, to try it again without the snapshots the first run wrote), installs what that commit's lockfile
says (without install scripts, which could rewrite the git hooks and config the worktree shares with
your checkout), copies in the spec files the change adds or edits (untracked ones too, each with its
`__snapshots__` file), runs them there, and removes the worktrees. It judges the tests that Bun's
reporter lists here and not on the base, by file and full `describe` path:

- **failed there**: good.
- **passed there**: "passes without the change".
- **did not load there**: an import the change creates does not resolve, or the file has an error.
  The assertions were never tried, so this is counted on its own, and is not a violation.
- **not run there**: skipped, a todo, or behind a hook that threw.
- **not found there**: the file loaded, and its report does not have the test (a name that holds the
  checkout's path, a test registered only when some file exists). `mode = "fail"` fails on this too.
- **not judged**: the test shares its name with one the base has, the base's own version of the file
  did not load, it is an `it.failing`, which passes by failing, or it has no snapshot to compare
  with there.

It runs in `pre-push` and `ci`, after `test`, or after every test class. A test gets its class's
`test_timeout_ms` there. Only the classes this run includes are judged: where one is left out, by the
mode or by `--skip`, what its specs need may be missing, and a test that fails there for that reason
would look proven. The output names each spec it left for that. What stops it from judging fails it in
either mode: a base that is not there, a base whose dependencies do not install, a changed spec that
does not load here. A shallow CI clone has no base: set `fetch-depth: 0` on `actions/checkout`. No
changed specs is a pass that says so. A changed spec that `bun test` would not run here (outside `[test] root`, under
`pathIgnorePatterns`, another runner's) is left alone, and the output says so.

What it cannot tell:

- A test whose body changed is not judged: a tightened assertion looks the same as a refactor.
- A renamed test counts as added, as does one moved to another file, and one whose name differs
  between checkouts (it holds a path, a date or a random value). A renamed file does not, where
  git sees the rename (an uncommitted one needs `git mv`). Renames are why `report` is the default.
- Only specs and their snapshots are copied. A test that fails there for want of a changed fixture or
  helper counts as failed; one that imports a new helper counts as not loaded.
- Files git ignores are absent there: `.env.test`, generated code, build output. A test that needs
  one counts as failed or not loaded.
- A base whose dependencies need their install scripts (a native module built on install) lacks what
  those make, with the same effect. So does a base with a symlink that leads out of the repository:
  the link is removed, so that nothing is written through it.
- The tests that run there share the repository's git config, hooks and refs, as in any worktree: one
  that changes those of the repository it runs in changes yours, as it does under `bun test`.
- They run as you, too. Where the temp root is inside the project, one that removes its worktree's
  `.git` and then runs git reaches your repository. The stage itself runs no git command in there.
- Submodules are not initialised there: a test that needs one counts as failed or not loaded.
- `it.failing` behind a destructuring (`const { failing } = it`) or a conditional alias is not
  recognised, nor is `.failing` on a wrapper of your own that is not named `it` or `test`. It is
  judged by what Bun reports: the wrong way round.
- A file the change adds for `toMatchFileSnapshot` is not copied, so the test is not judged. One kept
  outside the repository is not cleared between the two worktrees: the first run writes it, the
  second finds it, and the test counts as passing there.
- In a file with a `.only`, Bun lists the focused tests alone.
- It runs plain `bun test`, without the arguments of a `test` stage of your own.
- A test that blocks the process there (a loop the change fixes) holds the stage to its time limit.
- `[test.reporter] junit` in bunfig.toml overrides the report it reads, so it refuses to run: pass
  `--reporter=junit --reporter-outfile=<path>` to `bun test` instead.

## Stages

Each `*.stage.ts` in `scripts/stages/` default-exports one stage:

```ts
import type { Stage } from "am-i-done";

export default {
  id: "build",
  description: "The bundle builds",
  command: "bun run build", // a string (split on spaces, no shell), an argv array, or an async function
  phase: "test", // setup | check (default) | test | report
  modes: ["default", "ci"], // absent: every mode
  after: ["typecheck"], // within a phase; `before` works too
  timeoutMs: 120_000,
} satisfies Stage;
```

Phases run in order, and stages within a phase run side by side within the core budget unless
`after`/`before` or a `writes` conflict orders them (a fixer such as `lint --write` declares
`writes: ["*"]`). A project stage with a built-in's id replaces the built-in. Per-context behaviour
uses `ci`, `ai` and `sh`: `false` skips the stage there, and a function can rewrite its arguments.

A function stage is an `async` function that returns `true`, `false`, or
`{ success, error?, warnings?, output? }`; anything else fails. It receives `{ root, args, env,
logger, signal, context, mode, indexFile, verbose, failOnOutput }`. It runs in a `bun` process of its own, which
imports its module, so its deadline ends it like any command and a `process.exit` in it ends only
it (and fails it). Its log is shown when it fails. A stage that remembers a pass of its own (a
cache) checks `failOnOutput` first. `spawnCaptured` (exported) runs a command with the same care.
Every stage's environment carries `AM_I_DONE_RUN_ID` (the same for every stage of one run) and
`AM_I_DONE_WHOLE` (`1` when every stage of the mode runs, `0` under `--only`, `--from` or `--skip`),
for a stage that records something about the run as a whole.

A stage that checks what is being committed must read git's index, and before `git commit -a`, `-p` or
`-- <path>` that is a temporary one. `indexFile` is its path when a hook of this repository started the
run. Give it to the git commands of that stage only:
`env: indexFile ? { ...env, GIT_INDEX_FILE: indexFile } : env`. A stage whose `command` is not a function
can get it from `sh` and `ai`, which take a function of the options:
`(o) => ({ ...o, env: { ...o.env, GIT_INDEX_FILE: o.indexFile } })`.

## Rules

`bun run doing-it-wrong` runs the rule engine on its own: the built-in rules plus every
`*.rule.ts` in `scripts/rules/`. `--list` shows them by category, `--rule <id>` runs one, paths
narrow the files, and `--timings` prints wall time, files visited and files checked for each rule.

```ts
import type { Rule } from "am-i-done";

export default {
  id: "no-lodash",
  type: "import", // or "pattern" (a global regex over code), or "check" (a function)
  category: "architecture",
  pattern: /^lodash/,
  scold: "Use the standard library; lodash is not a dependency here.",
  guidance: ["Array and Object methods cover most of it.", "Ask before adding a dependency."],
} satisfies Rule;
```

A `pattern` rule ignores matches in comments and string literals (JSX text included) unless it
sets `scope: "all"` (or `"comments"`, for directives). `files` globs widen what a rule sees beyond source, so a rule over
`Dockerfile` or YAML is an ordinary rule. `tests: "exclude"` or `"only"` scope by test files.

A `check` rule returns `ctx.checked()` when it inspected the file and `ctx.skipped()` when the file
was out of scope. Its return type is a brand only the engine can mint, so a bare `return` does not
compile.

**Syntax trees.** A check rule that sets `ast: true` can call `ctx.ast()` for the file's tree (or `ctx.ast(path)` for another loaded file's, to follow an
import or a re-export), in
[TSESTree](https://typescript-eslint.io/packages/typescript-estree/) form (the ESTree dialect
typescript-eslint defines), with `range`, `loc` and `parent` on every node and the comments on the
program. It is parsed once per file and shared by every rule. A run is one pass over the files: every rule sees a file, then its
tree is let go. A tree asked for by path is kept until the run ends, so follow only the imports a rule needs. The parser is TypeScript (through
typescript-estree) when the project's package.json declares `typescript` and the version
installed is before 7, which has no API for it, else [oxc](https://oxc.rs), which ships with this package; `[rules] parser` picks one. A spec holds the two to the same tree over a
syntax corpus and this package's own source, so a rule cannot tell which ran. `ctx.ast().raw` is the
escape hatch: `tsNode(node)` gives the TypeScript compiler node behind a tree node, typed `unknown` (write
`as ts.Node | undefined`, with the `typescript` you have), and under oxc `result` is oxc's own output. Runs where no rule sets `ast: true` load neither parser. `walk` and
the `TSESTree` types are exported from `am-i-done`.

oxc is a native binary, and its x64 build needs a CPU with AVX. On one without (Intel Westmere
and older, such as the Xeon 5600 series), the first rule that parses under oxc kills the run with
SIGILL ("Illegal instruction"). On such a machine, parse with TypeScript instead: declare
`typescript` (before 7) in package.json, which `auto` then picks, or set `[rules] parser =
"typescript"` with it installed.

```ts
export default {
  id: "no-default-class-export",
  type: "check",
  category: "conventions",
  ast: true,
  scold: "Export classes by name.",
  guidance: ["`export class Foo`, then `import { Foo }`."],
  check(ctx) {
    for (const node of ctx.ast().program.body) {
      if (node.type === "ExportDefaultDeclaration" && node.declaration.type === "ClassDeclaration") {
        ctx.violated(node.loc.start.line, node.loc.start.column + 1, "export default class");
      }
    }
    return ctx.checked();
  },
} satisfies Rule;
```

**The import graph.** `ctx.graph()` is the project's import graph, built once per run from Bun's
native import scanner, with no parser: `edges`, `importers(file)`, `closure(file)` and `cycles()`.
Relative imports resolve the way TypeScript's bundler resolution does (`.js` written for `.ts`,
`index` files); a workspace package resolves through Bun to the project file behind it.
`import type` is not an edge, since it never runs. The built-in `no-import-cycles` uses it.
Parsed imports are cached under `.am-i-done` (or `[run] out_dir`), keyed on each file's content
hash and Bun's version. The resolved graph is built fresh every run, so a change to resolution
(tsconfig, package manifests, workspace links, `--conditions`, a gitignored target) cannot hide a
cycle. An unchanged tree or a one-file edit does not re-parse the rest. The cache is written only
when that directory is gitignored, or the tree is not a git repository.

**Timings.** Each rule's wall time is measured. `doing-it-wrong --timings` prints the breakdown.
A rule slower than `[rules] slowRuleMs` (default 5000; 0 turns the warning off) is named with its
time even when the run passes, and does not fail the gate. When the `rules` stage itself takes
longer than that budget, its output (and a passing run's warnings) name the slowest rules, even
if no single rule is over the budget.

**Liveness.** On a full run every rule must `checked()` at least `expected` files (default 1), and
every `anchors` predicate must find its marker somewhere in the tree. A rule whose target moved
fails loudly instead of passing as if the tree were clean. A rule with nothing to inspect yet sets
`expected: 0`.

**Fixtures.** Every rule needs at least one that fires, in
`scripts/rules/fixtures/<rule-id>__<scenario>.<ext>.fixture`, with `// @expect <n>` (default 0) and
optionally `// @path <path>` as comment lines of their own in its first lines. The path must be one
the rule looks at. They run on every run, so a rule that no longer catches what it was written for
fails. The `.fixture` suffix keeps
the type checker, linter and test runner away from code that is wrong on purpose. A rule that looks
across files gets a scenario: a directory `<rule-id>__<scenario>/` holding a small project, each
file at its path with `.fixture` appended and its own `@expect`. Each of a rule's `anchors` must
find its marker in the rule's fixtures.

**Suppression.** An exception says why, and where its removal is tracked:

```ts
// doing-it-wrong-ignore no-skipped-tests: waits on the upstream fix (#123)
it.skip("parses the new format", () => {});
```

It applies to its own line and the two below, in any comment syntax; in a script it must be a real
comment, not text in a string. `doing-it-wrong-ignore-file <rule-id>: <reason> (#123)` applies to
its whole file. A missing reason, a reason without an issue (with `[suppression] require_issue`, the
default), and a suppression that no longer suppresses anything are each a violation of their own.

A file that cannot carry the comment (generated code, JSON, a published package whose comments are
checked) is waived in done.toml instead, by rule, file and text on the line:

```toml
[[suppression.waive]]
rule = "no-reexport-shim"
file = "packages/client/src/index.ts"
match = "export type {"
reason = "the public API re-exports its types until the next major (#123)"
```

It has the same checks: the reason cites an issue, and a waiver that waives nothing fails the run.
Leave `match` out to waive the rule for the whole file, for one that is never edited (vendored or
hash-pinned code).

**Testing a rule in a spec.** Fixtures cover most rules. For a case built in code, or to cover a
rule's own helpers under `bun test`, `testRule(rule, { "src/a.ts": "..." })` (exported) runs it over
files held in memory, as the engine would, and returns what it found.

**Scope.** `[rules] exclude` applies to every rule, including one that names its own `files`.
A rule file that fails to load fails a full run, but the other rules still run, and `--rule <id>`
for another rule is not blocked by it.

### Built-in rules

`no-as-any`, `no-ts-ignore`, `no-ts-expect-error` (outside tests), `no-empty-catch`,
`shell-injection`, `no-import-cycles`, `no-focused-tests`, `no-skipped-tests`, `test-uses-bun-test`,
`no-raw-temp`, `no-return-before-cleanup`, and, once `[tests.unit]` is configured,
`no-spawn-in-unit-tests`.
Turn them all off with `[rules] recommended = false`, or one with
`skip = [{ id = "no-as-any", reason = "… (#123)" }]`.

## Samples

[`samples/`](samples/README.md) holds rules and stages to copy into a project: tests that pass
without testing anything, workspace import boundaries, leaked home paths, a coverage ratchet, dead
modules, specs that registered no tests, and more. [docs/ideas.md](docs/ideas.md) lists more that
are not written yet. [docs/bootstrap.md](docs/bootstrap.md) is the guide to setting a project up:
which rules and stages to pick, how to move a gate of your own onto the package, Zod schemas in a
`types` package, checking by hand that CI runs the gate, and the agent workflow around it.

## Temp files: `am-i-done/tmp`

Temp directories made by hand leak: a spec that throws before its cleanup, or a run that is killed,
leaves them behind, and they pile up unnoticed. `no-raw-temp` flags `mkdtemp`, `tmpdir()`, `/tmp/`
literals and `mktemp`, and points here:

```ts
import { tmpDir, tmpScope } from "am-i-done/tmp";

using dir = tmpDir("cache-"); // removed when the scope ends, even on a throw
await using scope = tmpScope(); // many things, released together, newest first; every cleanup runs
const out = scope.dir("out-");
scope.defer(() => server.stop());
```

`tmpFile(name)` gives a file path in a directory of its own, and `missingPath()` a path that must
still not exist when its scope ends. Everything lives under one root per process,
`$TMPDIR/amid-<pid>-XXXXXX`. The root is removed at exit, and a killed process's root is removed by
the next process that sees its pid is dead.

Add the preload so every test run sweeps first and cleans up after, naming any directory a spec
forgot to dispose (`AM_I_DONE_TMP_STRICT=1` makes that a failure):

```toml
# bunfig.toml
[test]
preload = ["am-i-done/tmp/preload"]
```

## Configuration

`done.toml` at the project root. Every key is optional; these are the defaults.

```toml
[run]
deadline_seconds = 1200            # the whole run; 0 disables
timeout_seconds = 300              # each stage, unless it sets timeoutMs; 0 disables
cores = 0                          # 0: every available core
rerun = "diagnose"                 # "off" | "pass"
out_dir = ".am-i-done"
strip_env = ["NODE_ENV", "GIT_*"]  # removed from every stage's environment

[stages]
recommended = true
load = []                          # exactly these built-ins, instead of all
skip = []                          # [{ id = "lint", reason = "… (#123)" }]
dirs = ["scripts/stages"]
# modes = { lint = ["default", "ci"] }  # a built-in's modes, in place of its own

[stages.fail-first]
enabled = false                    # see Fail first above
base = "origin/main"
mode = "report"                    # "fail"

[rules]
recommended = true
skip = []                          # [{ id = "no-as-any", reason = "… (#123)" }]
dirs = ["scripts/rules"]
include = ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"]
exclude = []                       # in addition to .gitignore; node_modules is never scanned
categories = { architecture = "…", conventions = "…", testing = "…", config = "…" }
parser = "auto"                    # for ctx.ast(): the project's typescript, else oxc ("typescript", "oxc")
slowRuleMs = 5000                  # warn when a rule takes longer than this; 0 turns the warning off

[tests]
slow_file_ms = 8000                # warn when a spec file takes longer than this; 0 turns the warning off

# [tests.unit], [tests.integration], [tests.e2e]: none by default; see Test classes above.
# files = ["src/**"]               # required
# exclude = []
# timeout_seconds = 60             # the stage; 0 disables. integration 300, e2e 900
# test_timeout_ms = 5000           # each test. integration 30000, e2e 120000
# coverage = false                 # true: bun test --coverage for this class
# slow_file_ms = 8000              # integration 40000, e2e 120000
# io_fence = false                 # unit only. true: processes and sockets throw

[suppression]
require_issue = true               # every waiver (suppression, skip, warnUntil) cites an issue
# [[suppression.waive]]            # for a file that cannot carry a comment; see Suppression above
# rule = "<id>", file = "<path>", match = "<text on the line>", reason = "<why> (#123)"

[cache]
skip = true
max_age_minutes = 60
specs = false                      # run only specs whose imports changed since they passed
```

`strip_env` exists because Bun loads `.env` into the gate's own process, so a `NODE_ENV=development`
there would reach `bun test`, which sets `test` only when the variable is unset. It also strips a git
hook's `GIT_DIR` and `GIT_INDEX_FILE`, which would otherwise point any git command a spec runs at the
hook's repository. A stage that needs the hook's index takes `indexFile` from its options (see Stages).

## Wiring it in

**Git hooks.** `am-i-done init --hooks` writes `.githooks/pre-commit` (`bun run am-i-done --pre-commit`)
and `pre-push` (`--pre-push`), and runs `git config core.hooksPath .githooks`. Before a commit or a push, lint
only checks: a fix there would land in the working tree while the commit takes the index (or the
push sends the commits), so it
fails and says how to fix and restage. Teammates run that
same `git config` once after cloning, or add `"prepare": "git config core.hooksPath .githooks"` to
package.json. Linked worktrees share that setting. Keep the path relative: git then runs the hooks of
the worktree you commit or push from, where an absolute path runs one checkout's hooks for all of them.

The built-in stages read the working tree, not the commit. After `git add -p`, or with anything else left
unstaged, a pre-commit run checks files as they are on disk: a commit whose fix is not staged passes, and can
fail in CI. Before a push it is the same with uncommitted work. The samples `no-large-files` and `privacy-guard` do
read what is being committed: with `--amend` that is only what is new compared with the commit being amended, not what
that one already holds.

`git merge` does not run the pre-commit hook when it makes the merge commit itself, and nor does
`git rebase --continue`: both are first checked before the push. A merge that stops at a conflict, and that you finish
with `git commit` or `git merge --continue`, does run it. The sample `conflict-markers` then stops a commit that still
has the markers in it.

**CLAUDE.md** (or AGENTS.md). Tell agents the one command, and what not to do with it:

```md
## Definition of done

`bun run am-i-done` is the definition of done: run it before saying work is finished, and before
every commit. It runs typecheck, lint, the architecture rules and the tests.

- A failure prints the fix and a rerun command (`--only <stage>`); the full log path is printed too.
- Never loosen the gate to get past it: no `.skip`, no suppression without a reason and an issue,
  no raised timeouts. If a rule is wrong, say so and propose changing the rule.
- `bun run doing-it-wrong --list` shows every rule; each failure explains itself.
- Temp files come from `am-i-done/tmp` (`using dir = tmpDir("x-")`), never `mkdtemp` or `/tmp`.
```

**A merge gate.** `am-i-done review-status <pr>` says whether a pull request may merge. It needs all of:

- a passing review of the head commit, posted as a comment by someone who can write to the repository
- no reviewer whose last review requests changes, whoever else has passed it
- every check in `[review] checks` succeeded, and no other check failed or still running
- no open review threads, not a draft, and not behind the base branch
- no GitHub review by someone who can write still requesting changes, and no other open pull request with
  the same head, whichever branch it is into: a status belongs to the commit, so both would show it
- each bot in `[review] bots`, if any, has reviewed, and has reviewed the head once changes were requested

A review is a comment that starts like this. `review-pr --post` in this repository writes it:

```md
**Disposition:** CHANGES_REQUESTED
**Head:** `<full commit SHA>`
**Base:** `main`
**Material:** 2
**Reviewer:** claude
```

The other dispositions are `PASS`, and `NO_VERDICT` for a review that failed: it allows nothing and is not a
change request. `**Material:**`, the number of blocking issues, is optional. When one reviewer's change requests on two
commits in a row do not bring that number down, the verdict is `decide`: more rounds are not settling it. A maintainer can overrule a review with `**Decision:** merge`, the same `**Head:**` and `**Base:**`
lines, and a reason. It covers that commit only, and never the checks. The record must be the first thing in
its comment, below at most a heading. Deleting one leaves no trace, and the record before it counts again.

`**Reviewer:**` says whose verdict it is, by one name or several with commas. Each reviewer's last record counts:

- A pass replaces the same reviewer's change request, on the same commit too. It never replaces another's.
- Who requested changes has to pass the same commit or a later one. A pass of an earlier commit takes nothing back.
  Where a force push has removed the order, only a pass of the head does.
- Who passed an earlier commit need not read the head again, as long as one reviewer passes it.
- Records without the line count as one reviewer for each person who posts them. Their change request on an earlier
  commit gives way to any later review of the head.

The name is taken at its word: whoever can write to the repository can post for any reviewer, as they can post a
decision. Comments by anyone else are not read at all.

A verdict that is not a record gives `decide`, whichever way it went: the gate does not try to tell a pass from a
change request in prose. What counts is a line or heading that starts with the word `Verdict`, `Disposition` or
`Decision`, with the value on that line or below it, as in `Verdict: PASS, I no longer request changes`. A sentence that
mentions a verdict, or a line that goes on in lower case ("Decision makers"), is an ordinary comment, and so is a
quote or a code block. An edited record is such a verdict too, even if it no longer looks like one, since others can
edit a comment that still shows its author's name. It blocks until one of these:

- a decision on the head
- the comment is deleted; post what it said as a record first
- each reviewer it names in a `**Reviewer:**` line posts a record of the same commit or a later one. Without a
  `**Head:**` line that says its commit, that has to be the head.
- when it names no reviewer, a review by anyone of a head that was pushed after it. Another review of the commit it
  was written about does not settle it. The time is from GitHub's log of the branch, not the commit's own date.
  Where that log cannot be read, this way out is closed.

Every check on the head counts, two with one name included. Only rerunning a workflow's job replaces its result: a
failure in an earlier run of the workflow stands until that run is rerun, or a commit is pushed. Of the results an
app reports under one name, the newest counts, as it does for GitHub's own required checks.

Exit codes: 0 may merge, 1 not yet, 2 usage or configuration, 3 could not be read, 4 a person decides.

`am-i-done init --review-gate` installs a workflow that puts the verdict on each pull request as the
`review-status` commit status. To turn it on:

1. Set `[review] checks`. Require one CI job that needs all the others, not each by name: the names come from
   the default branch, so a pull request that renames a required check cannot pass.
2. Under `workflow_run`, list your CI workflow and any other that reports on pull requests. The verdict waits
   for all checks, and one that finishes last without being listed leaves it pending.
3. Put your default branch under `push`. `init` fills it in when the clone knows it.
4. Merge it, then require that status on the default branch, from GitHub Actions only, with branches up to date
   and conversations resolved before merging. The status is re-evaluated when the base moves, but not in the
   same instant, and not at all when a thread is reopened.

Do not require it together with a merge queue yet: it does not report on the commit the queue tests, so
nothing would merge.

It runs the default branch's code, never the pull request's, and works in a public repository, where GitHub
blocks `pull_request_target` by default. So nothing tells it that a pull request was pointed at another branch or
became ready. A status stays on its commit, so only a pull request into the default branch can get a
success: do not require the status on any other. A draft can get one, and GitHub still does not merge a draft.

A pull request from a fork has no status, and is blocked, until its CI runs. For a first-time contributor,
CI needs your approval to run. These trigger nothing: resolving a thread, a review (not a comment) on a
fork's pull request, a check reported from outside GitHub Actions, closing another pull request with the same head,
and reopening one if your CI leaves out `reopened`, one of the default `pull_request` types. After one, run
`gh workflow run review-status.yml -f pr=<n>`.

After pointing a pull request at the default branch, start a new CI run before anything else: merge the default
branch into it, push another commit, or, if your CI runs on `reopened`, close and reopen it. That run reaches the
gate by itself. Rerunning the old one is not enough: a rerun tests the same merge commit again, with the old base,
and the gate cannot tell those checks from new ones.

Anyone who can push a branch can also write a workflow that sets the status, so it guards against mistakes, not
against a maintainer.

**CI.**

```yaml
- uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
  with: { bun-version-file: package.json }
- run: bun install --frozen-lockfile
- run: bun run am-i-done # CI is set here: the CI stages run, and fixers only check
```

## The doctor skill

`am-i-done-doctor` is an agent skill. An agent that follows it reads the repository's gate, CI, hooks,
tests and agent instructions, and recommends the few practices worth adopting there, each with its
evidence. It never runs as part of `am-i-done`, and it changes nothing until you ask.

`bunx am-i-done init --skill` does what `init` does, and also writes the skill to
`.claude/skills/am-i-done-doctor/SKILL.md`, where Claude Code finds it. For the skill alone, or for a
newer copy after an upgrade, copy the file from
`node_modules/am-i-done/templates/skills/am-i-done-doctor/` yourself.

It is plain markdown, so other agents use the same file. Copy the `am-i-done-doctor` directory to where
your agent looks for skills, or tell it: "Follow
node_modules/am-i-done/templates/skills/am-i-done-doctor/SKILL.md and report."

## The zero-backlog skill

[`skills/zero-backlog`](https://github.com/theshadow27/am-i-done/blob/main/skills/zero-backlog/SKILL.md) sets up a
new repository the way this one works, gate, reviews and branch protection included, and works its backlog down to
nothing. It is not in the npm package: tell your agent to follow it from a clone of this repository.

## Working on this repository

`bun run am-i-done` is the definition of done here too. After cloning, turn on the git hooks:

```sh
git config core.hooksPath .githooks
```

This covers every worktree of the clone, so run it once. Nothing runs it for you. Git then ignores
`.git/hooks`: a hook you already have there stops running until you unset `core.hooksPath`. A commit takes
about a second longer. A push runs the whole gate, tests included: about 25 seconds, and longer on a
busy machine.

## Status

In use, and before 1.0: a minor version can change behaviour. Planned work is in the
[issues](https://github.com/theshadow27/am-i-done/issues). [docs/ideas.md](docs/ideas.md) holds ideas
nobody has committed to.

## License

MIT
