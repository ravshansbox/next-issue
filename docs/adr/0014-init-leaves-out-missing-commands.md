# 14. Init leaves out missing commands

## Status

Accepted. Amends [ADR 11](0011-check-commands-in-config.md).

## Context

A project may lack a formatter, typechecker, linter or test runner. `init` stopped at the first empty answer, so it wrote no config and installed no skill. `set` checked the whole config, so missing commands could not be saved one at a time.

## Options

### A. Require every command in `init`

- Pro: a config that `init` writes is always complete.
- Con: the user must make up a command that always passes, or set up the tools without help.

### B. `init` leaves out the commands the user cannot answer

- Pro: the user gets the config and the skills, and adds the commands later.
- Con: `init` can write a config that `start` rejects.

## Decision

Option B.

- An empty answer to a required command question with no suggestion leaves the command out, and `init` names the missing commands.
- `set` saves a value while required commands are missing; it still rejects unknown keys and invalid values.
- The five commands stay required to run: `start` names every missing one and starts no run.

## Consequences

- `init` needs no LLM; the rest of the setup can be done later.
- `get` and other commands that read the whole config still fail until every required command is set.
