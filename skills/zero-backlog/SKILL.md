---
name: zero-backlog
description: Sets up a Bun repository whose merge gate is enforced by machine, and takes its backlog to zero open issues and pull requests, with the practices the am-i-done repository uses on itself. Use when asked for /zero-backlog, to start a repository that agents will build, or to work a backlog down to nothing.
---

# Zero backlog

You are the orchestrator: you agree the work with the owner, brief the agents that build and review, and merge.
You do not write the changes, a small fix after a review aside.

The example is the am-i-done repository, which went from a backlog to no open issue or pull request this way. The
practices below name the place where it does the same. Some leave nothing in the tree to point to, and are how that
work was run: the plan file, one message with every question, an orchestrator who briefs others, a worktree per
issue, what a brief holds, and merging one at a time. What it does not do is not here: it has no code owners, no bot
reviewer, no design document and no schema for every shape.

Run this from a clone of `https://github.com/theshadow27/am-i-done`, after `bun install` there. `$AID` is that clone,
and every path below is in it unless it says otherwise. What the owner's request forbids, or stops short of, goes
before anything here.

## 1. Agree

Look for what exists first: this package began as copies in several projects, merged into one. If something is
enough, say so and stop. Then ask the owner everything in one message, with your recommendation:

- What is it for, and what is out? Zero needs an edge.
- Public or private, and which names must never appear in it? GitHub protects a private branch only on a paid plan.
- May you merge when the gate allows it? What may agents never touch? Who decides when a review does not converge?

Write a plan file outside the repository: the owner's words, quoted, the order of work, and a dated log. Read it
again after a break or a compaction. The settings from step 3 and their undo go there too.

## 2. Set up

In the new, empty directory:

```sh
git init -b main
echo '{ "name": "<name>", "private": true, "type": "module", "module": "src/index.ts", "packageManager": "bun@1.5.0" }' > package.json
printf 'node_modules/\ncoverage/\n' > .gitignore
mkdir -p src scripts/stages .github/workflows
cp "$AID"/skills/zero-backlog/starter/{CLAUDE.md,done.toml} "$AID"/{tsconfig.json,bunfig.toml} .
cp "$AID"/skills/zero-backlog/starter/ci.yml .github/workflows/
cp -R "$AID"/.github/{ISSUE_TEMPLATE,dependabot.yml,pull_request_template.md} .github/
bun add -d am-i-done @types/bun
bunx --no-install am-i-done init --hooks --review-gate --skill
cp -R node_modules/am-i-done/samples/rules scripts/
cp node_modules/am-i-done/samples/stages/{conflict-markers,no-large-files,orphans,privacy-guard,specs-ran}.stage.ts scripts/stages/
cp "$AID"/scripts/rules/workflows-are-pinned.rule.ts scripts/rules/
cp "$AID"/scripts/rules/fixtures/workflows-are-pinned__* scripts/rules/fixtures/
```

`init` never overwrites a file, so the copied `done.toml` stays. In a repository that has code, `docs/bootstrap.md`
is the guide: run the rules first, and leave out the files it already has. Then edit:

- `tsconfig.json`: `include` is `["src", "scripts"]`.
- `bunfig.toml`: the preload is `am-i-done/tmp/preload`, and `ignorePatterns` goes.
- `scripts/rules/`: delete the sample rules that do not apply, each with its fixtures. am-i-done's own `done.toml`
  names those it leaves out, and why. A rule with nothing to inspect fails the run.
- `CLAUDE.md` and the issue forms: replace every `<...>`, and what is about am-i-done. Keep "Done when" in the forms:
  a change is reviewed against that list.

Write the first real module with its spec, then run `bun run am-i-done` until it passes. See it fail before you
trust it: a type error, a unit spec that starts a process, a `TODO` without an issue. Commit. Creating the GitHub
repository needs the owner's yes; then push `main`.

The first pull request turns on `[stages.fail-first]` in `done.toml`, which could not run before `main` was there.
The class `[tests.integration]` comes with the first spec that starts a process. To hold both classes to full
coverage together, copy `scripts/stages/coverage.stage.ts`, set its globs to yours, and put `coverage = true` in both.

## 3. Protect, last

Protection goes on when a few pull requests have gone through and `review-status` judged them right. Required
earlier, it can block the merge that would repair it. From `$AID`:

```sh
bun skills/zero-backlog/protect.ts <owner/name>                                        # what is missing; only reads
bun skills/zero-backlog/protect.ts <owner/name> --apply --save <file beside the plan>  # the owner says yes first
```

It sets what `main` has here: `gate` and `review-status` from GitHub Actions, up to date with `main`, conversations
resolved, admins included. It saves the settings from before and prints one command that restores them. Put that
command in the plan.

Then prove that it refuses, with a small pull request in each state. Try the merge only where
`gh pr view <n> --json mergeStateStatus` says `BLOCKED` or `BEHIND`, so that a hole does not merge it, and write down
what GitHub said. [#72](https://github.com/theshadow27/am-i-done/pull/72) lists the four refusals seen here, and adds
to `CLAUDE.md` what `main` refuses.

1. a red `gate`: commit a type error, and remove it afterwards;
2. no review of the head;
3. an open conversation;
4. behind `main`, with both checks green.

If one of them could merge, fix that before you go on.

## 4. Work the backlog

The rules are in the new repository's `CLAUDE.md`, from "Review and merge" in this one's. Your part:

- **An issue is work someone means to do**, with a "Done when" list. An idea is not: it goes in a file, as in
  `docs/ideas.md`. Each issue ends built, already done (say where), or declined (say why).
- **One issue, one branch in its own worktree, one pull request.** Other work it turns up becomes at most one issue.
- **A brief** gives the issue, the worktree, and what the repository does not say. The builder runs
  `CI=true bun run am-i-done` before it pushes, and reports what was checked, what was not, and which "Done when" item
  is not met.
- **Two different reviewers**, neither of them the builder. From `$AID`:
  ```sh
  bun run review-pr <n> --repo <owner/name> --post                                                  # claude and codex
  bun run review-pr <n> --repo <owner/name> --from <file> --reviewer <name> --material <n> --post   # any other
  ```
  The file holds `VERDICT: PASS` or `VERDICT: CHANGES_REQUESTED` once, then the review. Read a stranger's pull
  request yourself before you post a review of it.
- **A finding blocks only when it is plausible in normal use**, or an attacker could bring it about, and it says how.
  Whoever disagrees writes the reason in the description, and the same reviewer reads again.
- **`bunx --no-install am-i-done review-status <n>`**, in the new repository, says what is missing. Resolving a
  conversation starts nothing: run `gh workflow run review-status.yml -f pr=<n>` after it.
- **When it says `decide`**, the rounds are not converging, or a verdict is not a record. The maintainer decides, never
  the builder: fix, split, decline, or merge with a reason, in the form `README.md` gives under "A merge gate".
- **Merge one at a time.** The others are then behind: merge `main` into them, and one reviewer passes the new head.
- **A mistake made twice becomes a rule**, starting from its fixture (`docs/bootstrap.md`). Never loosen the gate to get past it.

## 5. Try what you shipped

After a release, install the published package in a new project and use it, as a stranger would. That is how
[#71](https://github.com/theshadow27/am-i-done/pull/71) was found. `.github/workflows/publish.yml` publishes from a tag on `main`, without a stored token.

## 6. Zero

Check it, do not claim it: `gh issue list` and `gh pr list` are empty, the gate passes on `main`, and step 5 was done
after the last merge. Tell the owner in one screen what it does now, what is known not to work, what was not checked,
and what only they can do. New work starts again at step 4.
