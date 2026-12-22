# 13. Format before each commit

## Status

Accepted. Amends [ADR 11](0011-check-commands-in-config.md).

## Context

`commands.format` was a check that wrote no files and ran in the local gate before each push. When an agent wrote code that worked but was not formatted, the check failed and a fixer round from `maxCiFixes` went on formatting alone. Formatting is mechanical, so the harness can do it.

## Options

### A. Keep `format` as a check in the local gate

- Pro: nothing changes for existing configs.
- Con: a fixer round from `maxCiFixes` is spent on formatting.

### B. Rely on git hooks of the project

- Pro: no change to the harness.
- Con: many projects have no such hook.

### C. Run `format` as a command that writes the formatting before each commit

- Pro: works for any language, with or without git hooks.
- Con: the first issue in a project whose base is not formatted may reformat unrelated files.

## Decision

Option C.

- `commands.format` writes the formatting, such as `cargo fmt` or `prettier --write .`. It is still required.
- The harness runs it in the worktree before each commit that can reach the base, only when the worktree has changes, and commits what it writes with the work: the implementer commit, every fixer commit and the squash. The merge of the base gets no format run, since the squash right after it formats the same files. The landing runs `commands.setup` on the merged base before the squash, so it formats with the dependencies of that base.
- A format command that fails or does not finish in `formatTimeoutMinutes` (default `1`) is handled like a git hook that stops the commit, from the `maxCommitFixes` budget.
- The local gate runs only `typecheck` and `lint`, plus `testChanged` when the config sets it. Without `testChanged` no local test runs, and the full test suite is left to CI.
- `init` suggests `<pm> run format` when the root `package.json` has a `format` script, as it does for the checks; that script must write the formatting.

## Consequences

- No check fix is spent on formatting.
- An existing config with a check command, such as `cargo fmt --check`, keeps working but formats nothing. Owners change it to a command that writes.
- Owners format the base once before they adopt this version.
