# How to Build Your Own AI Coding Harness

## From a GitHub issue to a change on `main`

Start with an existing coding agent. It says the parser is fixed and all tests pass. Ask the audience what they’d check before merging. Would they catch a missing test for zero?

Use their answers to draw the boundary. The agent chooses how to fix the bug. The orchestrator assigns the work, checks the proposed change and decides whether to proceed, retry or ask a person.

Use next-issue as the running example. Follow #912 from machine selection through review, push and CI. Close with ten issues overnight: what evidence would you want in the morning, and which decisions still need you?

## Decide what to automate

1. Automate repetitive work.
2. Remove the LLM from deterministic steps.
3. Set boundaries for what the harness can do on its own.
4. Let the user step in when the workflow needs their help.

## Prepare each ticket and project

5. Standardise ticket creation. State what must change and what must stay the same.
6. Require formatting, type checking, linting and tests. Specify which checks run locally and which run in CI.

## Implement and review each ticket

7. **Opt-in** — Choose different models or coding agents for individual roles.
8. Give each ticket a worktree. Enforce isolation separately from Git.
9. Have QA prepare regression tests before autonomous implementation.
10. Have a separate agent review the implementation.
11. Send review findings and failed checks back to the agent for correction.

## Handle overlapping work

12. **Concurrency (default)** — Work on another ticket while CI runs, even with one agent slot.
13. **Parallelism (opt-in)** — Set `concurrency` above 1 to run agents on multiple tickets at once.

## Monitor, recover and improve

14. Record decisions, actions, outcomes and usage by role. Track actual costs separately.
15. Roll back changes that break the main branch.
16. Save progress so interrupted work can resume safely after a crash.
17. Identify recurring human interventions and automate them.
