# 10. Agent CLIs chosen by cli

## Status

Accepted

## Context

Claude Code only was the first design. Users want to run the agents with the agent CLI they already have, so that they keep its model providers.

## Options

### A. Claude Code only

- Pro: one engine to build and test.
- Con: users of other agent CLIs must use Claude Code.

### B. Several agent CLIs, chosen by `cli`

- Pro: users keep their CLI.
- Con: agent runs, tool names and failures differ per engine, so each needs its own parsing and tests.

## Decision

Option B. The worker runs its agents with the installed CLI chosen by `cli` in the config (by default the first of `pi`, `claude` and `codex` on `PATH`) or for one run by `start`, in its headless JSON mode. A setting in the `models` block can name another CLI for its agent role. Every agent runs with the same tools and sandbox for every CLI; the reviewer relies on its prompt to change nothing and on the harness discard after the review. [Behaviour](../behaviour.md#requirements) lists the supported CLIs.

## Consequences

- A user needs one of the supported CLIs, set up and logged in.
- For pi and Codex, the harness detects only rate limit and overload account errors; other account errors count as ordinary agent failures.
- The skills are installed for every supported CLI.
- Every CLI runs with its skills on, so the `create-issue`, `answer-hand-over` and `set-up-repository` skills may reach the agents; the prompts tell the agents not to use them.
- No agent, including the reviewer, has a sandbox or approvals.
- The CLI of a going run can be switched; work in progress keeps its CLI.
