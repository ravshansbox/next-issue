# 7. Agent isolation

## Status

Accepted

## Context

The implementer and the fixer must edit files and run any command a project needs. The hunter must write and run a test that reproduces each bug it files. The reviewer must not change anything; it inspects only the diff without running validation, though it still needs tools to read files and git history. Every agent runs with the rights of the user.

## Options

### A. A container for each agent shell

- Pro: a real limit on what an agent can reach.
- Con: needs a container runtime and an image with the tools of each project.
- Con: checks that write files fail on a read-only mount, and each command starts slower.

### B. An allowlist of commands

- Pro: no new runtime.
- Con: weak: `npm test`, `git` hooks and `node -e` run any code, and pipes or quoting get round a pattern match.
- Con: the list differs for each repository.

### C. A full shell, with the limits documented

- Pro: no new code or runtime, and each agent keeps every check it needs.
- Con: no real limit.

## Decision

Option C.

- Every agent, including the implementer, the fixer, the hunter and the reviewer, runs with the same tools and sandbox, with permission checks off. The hunter works in its own worktree, which the harness resets and cleans before each hunt.
- The reviewer's prompt tells it to change nothing. After each review, the harness discards its tracked worktree changes and commits and resets the branch to the commit from before the review.
- The docs state the limits and advise running the whole harness in a container, which covers every agent at once.

## Consequences

- An agent can still change files outside its worktree, keep ignored files and act on the remote with the user's `git` and `gh` rights.
- Only trust in the people with write access (ADR 6) or a container around the harness prevents it.
