# Security policy

## Reporting a problem

Report it privately on GitHub: open the repository's **Security** tab and choose
[Report a vulnerability](https://github.com/theshadow27/am-i-done/security/advisories/new). Please do
not open a public issue for it. Say which version you ran, what happens, and the smallest project
that shows it.

## Which versions get fixes

The latest minor version, as a new release. Older ones do not get fixes: upgrade to the latest.

## What counts

`am-i-done` runs a project's own code by design. Its stages, rules, specs, `done.toml` and
package.json scripts run with your permissions, so running the gate in a checkout you do not trust is
running that checkout's code. That is not a vulnerability.

These are:

- Something the gate should only read (a source file it scans, a fixture, a file or branch name)
  makes it run a command.
- It ends processes it did not start, or deletes or overwrites files outside the project and its own
  temp directories.
- It sends anything about a project over the network, or writes secrets where other users of the
  machine can read them.
- The published package differs from its tag, or the release workflow can be made to publish
  something else.

A check that misses what it should catch, or can be talked into passing, is a bug: open an
[issue](https://github.com/theshadow27/am-i-done/issues).
