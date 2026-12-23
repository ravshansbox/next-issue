# 12. Init suggests commands

## Status

Accepted. Amends [ADR 11](0011-check-commands-in-config.md).

## Context

ADR 11 made `init` ask for each command with no suggested answer, and the harness stopped reading `package.json` and lock files. In a JS/TS project, the root `package.json` and its lockfile already imply the commands, so the user types what the tool could suggest.

## Options

### A. No suggestions

- Pro: nothing to detect.
- Con: the user types commands the project already implies.

### B. `init` suggests answers from the root `package.json` and lockfiles

- Pro: the user accepts the commands with Enter.
- Pro: the config still holds every command, so the worker stays language-neutral.
- Con: only JS/TS projects get suggestions.

## Decision

Option B.

- With a root `package.json`, `init` asks for the package manager and suggests one from the project.
- It suggests the install command for `setup`, and the root script of the same name for `format`, `typecheck`, `lint` and `test`, and the `test:changed` script for `testChanged`.
- Only `init` reads `package.json` and lockfiles; the worker still reads only the config.

## Consequences

- JS/TS projects can accept the commands with Enter.
- Other projects, and workspace packages, get no suggestions.
