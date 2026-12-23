# How to Build Your Own AI Coding Harness

## Decide what to automate

1. Automate repetitive work.
2. Let agents exercise judgement. Use code for decisions that follow fixed rules.
3. Set boundaries for what the harness can do on its own.
4. Set timeouts for agent calls and checks. Limit review rounds and repair attempts.

## Prepare each issue and project

5. Standardise issue creation. State what must change and what must stay the same.
6. Require formatting, type checking, linting and tests. Specify which checks run locally and which run in CI.

## Choose the next issue

7. Watch for new issues and claim the oldest eligible one.
8. Wait for blockers to close. Mark a parent issue as blocked by the sub-issues it depends on.
9. Label each issue with the machine working on it. Skip issues assigned to other machines.
10. **Opt-in** — Have an agent hunt for bugs and file issues when the queue runs low.

## Implement and review each issue

11. **Opt-in** — Choose different models or coding agents for individual roles.
12. Give each issue a worktree. Enforce isolation separately from Git.
13. Ask for clarification before editing when the requirements are ambiguous.
14. Have a reviewer verify claims that the issue is already resolved.
15. Have QA prepare regression tests. With local testing enabled, check that they fail before implementation and pass afterwards.
16. Have a separate agent review the diff and report findings. Let the harness decide which findings require fixes.
17. Send findings to a fixer and review the revised change.

## Handle overlapping work

18. **Concurrency (default)** — Work on another issue while CI runs, even with one agent slot.
19. **Parallelism (opt-in)** — Set `concurrency` above 1 to run agents on multiple issues at once.
20. Let the harness manage Git. Squash each approved change into one commit and land changes one at a time.

## Verify delivery and recover from failures

21. Check CI for the exact commit pushed to the main branch before closing the issue.
22. Retry eligible failed CI jobs once before sending the failure logs to a fixer.
23. Revert a change that breaks the main branch when repair attempts run out. If the CI result is unknown, stop and ask a person.
24. Save progress so interrupted work can resume safely. Check whether a push landed before retrying it.
25. Hand over blocked work with a specific question. Continue unrelated work when safe and resume after a person answers.

## Monitor and improve

26. Post progress, review findings and links to commits on the GitHub issue.
27. Record decisions, actions, outcomes and usage by role. Track actual costs separately.
28. Identify recurring human interventions and automate them.
