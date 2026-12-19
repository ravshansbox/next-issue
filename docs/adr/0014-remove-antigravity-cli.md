# 14. Remove Antigravity CLI support

## Status

Accepted. Amends [ADR 10](0010-agent-clis.md).

## Context

ADR 10 added pi, Claude Code, Codex and Antigravity CLI (`agy`). `agy` needs a Google login, so CI cannot run it and its tests replay a fake script. Its model slugs, thinking level and session handling are unverified, and each engine adds its own parsing and tests.

## Options

### A. Keep `agy`

- Pro: users of Antigravity CLI keep their CLI.
- Con: the harness keeps an engine that CI cannot test against the real CLI.

### B. Remove `agy`

- Pro: three engines, each tested against the real CLI in CI.
- Con: configs with `cli` set to `agy` fail validation, and users of Antigravity CLI must use another CLI.

## Decision

Option B. The supported CLIs are `pi`, `claude` and `codex`.

## Consequences

- A config with `cli` set to `agy` or `start --cli agy` fails with an error that names the three supported CLIs.
- The `agy` engine, its tests, its fake script and its docs are removed.
