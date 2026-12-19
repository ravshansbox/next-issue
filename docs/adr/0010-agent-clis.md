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

Option B. The worker runs its agents with the installed CLI chosen by `cli` in `.next-issue/config.json` (`pi` by default) or `start --cli` for one run, in its headless JSON mode. One `models` block applies to whichever CLI runs. Every agent runs with the same tools and sandbox for every CLI; the reviewer relies on its prompt to change nothing and on the harness discard after the review. [Behaviour](../behaviour.md#requirements) lists the supported CLIs.

## Consequences

- A user needs one of the supported CLIs, set up and logged in.
- A pi or Codex failure that names a rate limit, an overloaded API or a used-up quota is an account error that gets the same wait-and-retry as Claude Code; the other six account-error kinds are not detected for pi or Codex, so they stay ordinary agent failures.
- `init` and `start` install the `create-issue` and `answer-hand-over` skills in `.agents/skills` as well as `.claude/skills`, so pi and Codex find them too.
- Every CLI runs with its skills on, so the `create-issue` and `answer-hand-over` skills may reach the agents; the prompts tell the agents not to use them.
- Every Codex agent, including the reviewer, runs with no sandbox and no approvals (`--dangerously-bypass-approvals-and-sandbox`), matching the other CLIs; the reviewer's prompt tells it to change nothing and the harness discards its changes after the review.
- `start --cli <other>` on a going run switches its CLI for the issues it claims and the hunts it starts after the switch; an issue or a hunt that is going at the switch keeps its CLI until it ends. The switch holds for that run only and does not change `cli` in the config.
- Tests run the real pi against a fake Anthropic API and the real Codex against a fake OpenAI Responses API; CI installs both.
