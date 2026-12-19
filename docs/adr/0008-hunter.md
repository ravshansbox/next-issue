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

- Hunting is off by default. `--hunt on` or `npx -y next-issue@latest hunt on` turns it on, and it needs watching.
- The hunter hunts only while fewer than `huntCap` ready issues wait, and files at most enough to reach it.
- It follows `.next-issue/hunt.md`, or a built-in prompt.
- The built-in prompt files only bugs that a user hits in normal use, and proposes to remove or simplify code that an earlier fix added instead of adding another guard, so the hunter does not file rare edge cases or grow the code it hunts.
- Each issue starts its problem with a `Severity: high`, `medium` or `low` line, and the hunter files only findings at the `huntSeverity` threshold and above, `medium` by default. This rule holds with `.next-issue/hunt.md` too. It goes back on part of the earlier choice to file only high findings, which left owners who wanted more findings to copy the whole prompt.
- It works in its own worktree and gets the tools of the implementer (ADR 7). It reproduces each bug with a failing test before it files it, and files nothing it cannot reproduce, so a hunted issue is not a guess. The issue holds the test, its failure output and an acceptance criterion that the test fails before the fix and passes after it.
- Its issues get the ready label, the `source:hunt` label and the matching `severity:*` label, and are set to the native `Todo` status where GitHub has issue statuses. Turning hunting on is the human step for them (ADR 2).
- After a hunt that files nothing, fails or is skipped, it waits 1, 2, 3, 5, then 10 minutes.

## Consequences

- The hunter files issues as the `gh` user, so they pass the write-access check (ADR 6).
- There is no limit on the number of hunts in a run.
