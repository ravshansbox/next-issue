# 10. Claude Code and pi

## Status

Accepted. Replaces ADR 1.

## Context

ADR 1 chose Claude Code only. Users want to run the agents with pi (https://github.com/earendil-works/pi), and later with other coding agents, so that they keep the agent and the model providers they have.

## Options

### A. Claude Code only

- Pro: one engine to build and test.
- Con: users of pi must use Claude Code.

### B. Claude Code and pi, chosen by `cli`

- Pro: users of pi keep pi.
- Con: agent runs, tool names and failures differ per engine, so each needs its own parsing and tests.

## Decision

Option B. The worker runs its agents with the installed `claude -p` or `pi --mode json`, chosen by `cli` in `.next-issue/config.json` (`pi` by default) or `start --cli` for one run. One `models` block applies to whichever CLI runs.

## Consequences

- A user needs Claude Code or pi, set up and logged in.
- A pi failure is an ordinary agent failure: pi gives no account error code, so it gets no wait-and-retry.
- `init` and `start` install the `create-issue` and `answer-hand-over` skills in `.agents/skills` as well as `.claude/skills`, so pi and Codex find them too.
- Every CLI runs with its skills on, so the `create-issue` and `answer-hand-over` skills may reach the agents; the prompts tell the agents not to use them.
- A going run keeps its CLI; `start --cli <other>` refuses.
- Tests run the real pi against a fake Anthropic API; CI installs pi.
