# <name>

<What it does and for whom, in two or three sentences.>

## Done means

`bun run am-i-done` passes: before you say work is finished, and before every commit. CI adds the integration
specs and `fail-first`, which reports tests that pass without the change, once `done.toml` turns them on.
`CI=true bun run am-i-done` runs all of that here: do it before you push. A spec that starts a process, itself or
through what it tests, is integration: name it `x.int.spec.ts`. The hooks run once someone has run
`git config core.hooksPath .githooks` in the clone.

Never loosen the gate to get past it: no skip, exclusion, raised limit or suppression whose reason would not
convince a reviewer. If a rule is wrong, say so and change the rule, with a fixture.

## Review and merge

- One pull request per issue. Other work it turns up goes in the description, and becomes at most one issue. The
  description says what was checked, what was not, and which "Done when" item is not met.
- Two different reviewers read the head commit, and neither wrote the change. In a clone of theshadow27/am-i-done,
  `bun run review-pr <n> --repo <owner/name> --post` reviews it. A reviewer outside that script is recorded with
  `--from <file> --reviewer <name>`: a verdict in a comment written by hand counts for nothing and blocks the merge.
- Answer each blocking finding with a fix, or with the reason it is wrong in the description, and have the same
  reviewer read it again. Another reviewer's pass does not settle it.
- A finding blocks only when its scenario is plausible in normal use, or an attacker could bring it about on purpose,
  and it says how it comes about. A far-fetched one is declined with the reason, not built for.
- `bunx --no-install am-i-done review-status <n>` says what is missing. When it says `decide`, a maintainer decides,
  never the agent that wrote the change.
- Whoever wrote a change does not merge it unreviewed.

## Conventions

- Every new rule ships fixtures: at least one that fires and one that does not.
- Temp files come from `am-i-done/tmp`. Never `mkdtemp` or `tmpdir()`.
- Comments say why, not what.
