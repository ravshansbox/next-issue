# 11. Check commands in the config

## Status

Accepted. Amended by [ADR 13](0013-format-before-each-commit.md) and [ADR 14](0014-init-leaves-out-missing-commands.md).

## Context

The earlier design required a root `package.json` with the scripts `format`, `lint`, `typecheck` and `test` on the base branch, and guessed the package manager and the setup command from lock files. A project in another language, such as a Rust project with only `Cargo.toml`, could not use the harness without a `package.json` it does not need.

## Options

### A. Keep the `package.json` scripts

- Pro: no config to write for npm-style projects.
- Con: other projects are not supported.

### B. Five required shell commands in the config

- Pro: works with any language and build tool.
- Pro: the owner sets each command on purpose, so the gate still shows a set-up project.
- Con: one trivial command, such as `true`, passes the rule.

## Decision

Option B.

- A required `commands` field holds `setup`, `format`, `typecheck`, `lint` and `testChanged`, with no defaults. A missing or unknown command stops the run when the config is read.
- The harness runs `setup` before the agents and checks need the dependencies, `format` before each commit that can reach the base (ADR 13), and `typecheck`, `lint` and `testChanged` before each push. The harness does not run the full test suite, so CI must. A project that cannot select changed tests can set `testChanged` to its full test command.
- `init` asks for each command in the terminal.
- `setupCommand` is removed; the harness no longer reads `package.json` or lock files.

## Consequences

- A project in any language can use the harness.
- An existing config needs `commands`; an old `setupCommand` stops the run as an unknown field.
- `init` needs a terminal.
