---
name: create-issue
description: Turn a problem into a clear GitHub issue that the next-issue worker can claim. Use when the user wants to write, file or create an issue, or discusses, decides on or asks for a change to the code of a repository that has `.next-issue/config.json`. In that case, file an issue with this skill instead of editing files. Once the user decides on the change, file an issue, and never ask whether to file it or whether to make the change in this session instead. Not for next-issue worker agents (the implementer, reviewer, fixer and hunter).
---

# Create an issue

Turn the problem of the user into one GitHub issue, or a split of linked issues, in the format of `template.md`, next to this file. Propose separate issues for unrelated changes, even two one-line fixes, and for a change that does not fit one atomic commit that leaves the trunk green. Keep related work together when it fits one atomic commit that leaves the trunk green.

When the user discusses, decides on or asks for a change to the code of a repository that has `.next-issue/config.json`, do not edit files. Once the user decides on the change, file an issue, and never ask whether to file it or whether to make the change in this session instead.

Run any next-issue command as `npx -y next-issue@latest <command>`. Never run it from the `PATH`, a global install or a local build.

1. Understand the problem. Restate it in your own words.
2. Resolve the repository and configuration with one read-only command:

   ```bash
   printf '{}' | npx -y next-issue@latest context
   ```

   It prints JSON with `root` (the main worktree path, also when you work in a linked worktree such as `.worktrees/<name>`), `remote`, `host`, `owner`, `name` and `labels` (all effective label names, with defaults filled in). That is the repository the worker reads. When `host` is `github.com`, `<repo>` is `<owner>/<name>`; on any other host, `<repo>` is `<host>/<owner>/<name>`. Pass `--repo <repo>` to every `gh` command but `gh api`, which gets the host instead, since gh otherwise may pick another remote, such as `upstream`. When the command fails with exit code 1, report its error and stop.

   Investigate the code when the problem touches it. Read the relevant files and note what you find, with file paths. Run `gh issue list --repo <repo>` and note each open issue that must be done first, including the issues you create in the same session.

3. Judge whether the change addresses one logical change and fits one atomic commit that leaves the trunk green. When either condition is not met, propose a split into issues that each address one logical change, land alone and keep the trunk green, in the order they land, and note which issues of the split each one depends on, linking only actual dependencies.
4. Ask numbered questions about anything that is unclear: the scope, the expected behaviour, the acceptance criteria. When you propose a split, ask the user to confirm the split before filing it, with the other questions. Label options with letters and recommend one. Ask again until no question is open.
5. List every choice the implementer would have to make, for example the approach, where data comes from, what to delete and which files to change. Ask the user about each choice that has more than one reasonable answer, with lettered options and a recommended one. Ask these with the questions of step 4.
6. Once the user has decided on the change and no question is open, create the issue without asking whether to file it or whether to edit files directly. Write the body from `template.md` into a temporary file. Keep every heading of the template and its order. Write each answered choice in `Decisions`. Leave `Decisions` empty when no choice needed asking. Leave `Open questions` empty.

7. Write the plan as JSON in a temporary file. Pass either one issue or every issue of a confirmed split, in the order they are created:

   ```json
   {
     "issues": [
       { "title": "<title>", "body": "<body from template.md>" },
       { "title": "<title>", "body": "<body from template.md>", "blockedBy": [12, 13] }
     ]
   }
   ```

   `blockedBy` holds the numbers of existing issues an issue depends on. When an issue of the split depends on an earlier issue of the same split, list its zero-based position there in `dependsOn`, such as `"dependsOn": [0]` for the first issue. Leave out both fields when the issue has no blocker. Run the CLI once with the plan on standard input:

   ```bash
   npx -y next-issue@latest create-issue < <plan>
   ```

   It creates each issue with every blocker linked at creation, sets the native issue status of each new issue to `Todo`, and adds the configured ready label unless it is empty; it adds no other label. A failed status update does not stop it: it goes on to label the issue and run `start`. It needs GitHub CLI 2.94.0 or later for blocker links; when gh is older it refuses before writing any issue and prints the upgrade steps, so ask the user to upgrade gh.

   It prints JSON with `issues` in plan order, each holding `title`, `number`, `url` and `progress` (`created`, `status` and `labeled`), and `start` with the outcome of one `start` after the full split. When it fails after creating some issues, such as on a label or network failure, run the same command again with the same plan to resume: it keeps completed issues, reconciles an uncertain create by finding the matching issue before retrying, and does not create duplicates. When it reports an authentication or permission failure, report its recovery steps and let the user restore gh access before running the same plan again.

8. Give the user the issue url, or each url of a split, and the outcome of `start` from the JSON, in one line, and stop. When `start` fails with `the run is stopping`, report that as the outcome and do not retry.

9. When the user asks for a change to the issue, make the change on GitHub. Write the new body into the temporary file and run:

   ```bash
   gh issue edit --repo <repo> <number> --body-file <file>
   ```

   To change the title, run:

   ```bash
   gh issue edit --repo <repo> <number> --title "<title>"
   ```

Once the issue exists, do not implement it in this session. The next-issue worker does the work.

## Sections

- Problem: what is wrong or missing, and who it affects.
- Context and findings: what you found in the code and the docs, with paths.
- Decisions: each choice the user made about how to do the change, with the chosen option. Empty when no choice needed asking.
- Acceptance criteria: a list of checks that show the issue is done, each one observable. Name each concrete target, such as each file, test or item, instead of a count or a general phrase like "update the docs". Write each check as a plain bullet (`- `), not a task-list checkbox (`- [ ]`), since nothing ticks the boxes.
- Out of scope: what the issue does not cover.
- Open questions: empty when the issue is created.
