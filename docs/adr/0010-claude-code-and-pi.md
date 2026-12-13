# 10. Claude Code, pi and Codex CLI

## Status

Accepted. Replaces ADR 1.

## Context

ADR 1 chose Claude Code only. Users want to run the agents with pi (https://github.com/earendil-works/pi) and Codex CLI (https://github.com/openai/codex), so that they keep the agent and the model providers they have.

## Options

### A. Claude Code only

- Pro: one engine to build and test.
- Con: users of pi must use Claude Code.

### B. Claude Code, pi and Codex CLI, chosen by `cli`

- Pro: users of pi or Codex CLI keep their CLI.
- Con: agent runs, tool names and failures differ per engine, so each needs its own parsing and tests.

## Decision

Option B. The worker runs its agents with the installed `claude -p`, `pi --mode json` or `codex exec --json`, chosen by `cli` in `.next-issue/config.json` (`pi` by default) or `start --cli` for one run. One `models` block applies to whichever CLI runs.

## Consequences

- A user needs Claude Code, pi or Codex CLI, set up and logged in.
- A pi or Codex failure is an ordinary agent failure: neither gives an account error code that the harness reads, so it gets no wait-and-retry.
- `init` and `start` install the `create-issue` and `answer-hand-over` skills in `.agents/skills` as well as `.claude/skills`, so pi and Codex find them too.
- Every CLI runs with its skills on, so the `create-issue` and `answer-hand-over` skills may reach the agents; the prompts tell the agents not to use them.
- The Codex implementer and fixer run with no sandbox and no approvals; the Codex reviewer and hunter run in the `read-only` sandbox, which also blocks the network, so a check that writes files fails for them and the Codex hunter cannot run `gh` to file issues.
- A going run keeps its CLI; `start --cli <other>` refuses.
- Tests run the real pi against a fake Anthropic API and the real Codex against a fake OpenAI Responses API; CI installs both.
