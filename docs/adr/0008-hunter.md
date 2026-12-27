# 8. The hunter

## Status

Accepted

## Context

A watching run waits when no issue is ready. In a humanless flow (ADR 2), the harness can use that time to find its own work.

## Options

### A. A hunter in the run, opt-in

An agent reads the repository for bugs and files issues that are ready to claim.

- Pro: the run keeps finding and fixing bugs with nobody filing issues.
- Con: no person checks a hunted issue before it is claimed.
- Con: the hunter tends to find rare edge cases, often in code that earlier hunted fixes added.

### B. No hunter

- Pro: less code, and every issue comes from a person.
- Con: the run waits idle when no issue is ready.

## Decision

Option A.

- Hunting is off by default, the user turns it on, and it needs watching.
- The hunter hunts only while fewer than `huntCap` ready issues wait, and files at most enough to reach it.
- It follows `.next-issue/hunt.md`, or a built-in prompt.
- The built-in prompt files only bugs that a user hits in normal use, and proposes to remove or simplify code that an earlier fix added instead of adding another guard, so the hunter does not file rare edge cases or grow the code it hunts.
- Each issue states a severity of high, medium or low, and the hunter files only findings at the `huntSeverity` threshold and above, `medium` by default. This holds with `.next-issue/hunt.md` too, so owners who want more findings need not copy the whole prompt.
- It works in its own worktree and gets the tools of the implementer (ADR 7). It reproduces each bug with a failing test before it files it, and files nothing it cannot reproduce, so a hunted issue is not a guess. The issue holds the test, its failure output and an acceptance criterion that the test fails before the fix and passes after it.
- Its issues get the ready label and labels that mark them as hunted and give their severity. Turning hunting on is the human step for them (ADR 2).
- It backs off after a hunt that files nothing, fails or is skipped.
- With a list of hunter models, all but the last hunt independently and debate once, and only the last judges; the harness files what it approves, so a judge that stops early has filed nothing. A quota limit leaves a hunter out instead of ending the hunt, and pending findings survive a restart. There is no voting and no fallback judge.

## Consequences

- The hunter files issues as the `gh` user, so they pass the write-access check (ADR 6).
- There is no limit on the number of hunts in a run.
