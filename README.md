# next-issue

A small harness that works through the open issues of a GitHub repository with the pi, Claude Code or Codex CLI you have installed. Run it inside a git repository.

## Overview

The harness claims the oldest open issue with the `status:todo` label and gives it its own git worktree and branch. A QA agent writes the tests, an implementer agent does the work, and a reviewer agent judges the diff, with a fixer agent for its findings. The harness then pushes the change to the base branch as one commit, with no pull request, and waits for its checks. When they pass, it closes the issue. When a budget runs out or the work cannot go on, the issue gets `status:needs-human` and goes to a person. Then the harness takes the next issue.

The harness is built for a flow with as few people in it as possible: people state the problem and make the decisions, and agents do the rest: the skills write the issue and the hand-over answer, and the harness does the work. [ADR 0002](https://github.com/ravshansbox/next-issue/blob/main/docs/adr/0002-humanless-flow.md) records this principle, its accepted risks and the setup it recommends.

```mermaid
flowchart TD
    claim[Claim the oldest status:todo issue] --> worktree[Add a worktree and branch]
    worktree --> qa[QA writes the tests]
    qa --> implement[Implementer does the work, harness commits]
    implement --> review{Reviewer finds an open finding?}
    review -- yes --> fixReview[Fixer deals with the findings]
    fixReview --> review
    review -- no --> land[Merge the base branch in, squash and push to it]
    land --> checks{Checks on the base branch pass?}
    checks -- no --> fixCi[Fixer repairs the build]
    fixCi --> land
    checks -- yes --> done[Close the issue, set status:done]
    fixCi -. budget runs out, revert .-> human[Hand over to a person: status:needs-human]
    fixReview -. budget runs out .-> human
    done --> claim
    human --> claim
```

## Architecture

Each repository has one worker, the `serve` command of next-issue, and any number of clients that talk to it at the same time: instances of the `next-issue` CLI, see [ADR 0004](https://github.com/ravshansbox/next-issue/blob/main/docs/adr/0004-one-worker-any-number-of-clients.md).

## Install and quick start

You need macOS or Linux, Node 24 or later, git 2.40 or later, `gh` logged in with write access to the repository, a `remote` on GitHub, and pi, Claude Code or Codex CLI. See [Requirements](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#requirements).

Set up the repository with `init`, which asks for the commands (see [Configuration](#configuration)), then run the harness inside it:

```bash
npx -y next-issue@latest start
```

Give an issue the `status:todo` label to have it picked up. To hold it back, mark it as blocked by another issue on GitHub; it is picked up once all its blockers close. `start` exits once the run has started in the background. Follow the run with `npx -y next-issue@latest logs` and stop it with `npx -y next-issue@latest stop`.

`init` also installs the `create-issue` skill, which writes an issue that the harness can claim, and the `answer-hand-over` skill, which helps you answer a hand-over. It also installs the `set-up-repository` skill: ask your agent to use it when the repository lacks a formatter, typechecker, linter, test runner or CI, or a command for one.

## Configuration

To set up a repository, run:

```bash
npx -y next-issue@latest init
```

It asks for your `setup`, `format`, `typecheck`, `lint` and `testChanged` commands, writes `.next-issue/config.json` and installs the skills. An empty answer to a required command question with no suggestion leaves that command out; `start` refuses to run until you `set` it. `init` replaces an existing config file with your commands only. Read or change one key with `get` and `set`; `set <key> --default` removes the key from the repository config. `--append <model>` and `--remove <model>` change the model list of `models.reviewer`. `get -g` and `set -g` (or `--global`) read and change the global file, also outside a repository; `set -g <key> --default` removes the global value, so a repository without its own value uses the built-in one; `get --show-origin` shows where each effective value comes from. See [Set up and configure](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#set-up-and-configure).

Put personal settings, such as `cli` and `models`, in the optional `~/.config/next-issue/config.json` to use them in every repository. A run flag or switch wins over the repository config, which wins over this global file, which wins over the defaults below. With no `cli` set, the first of `pi`, `claude` and `codex` on `PATH` runs the agents. `commands`, `remote`, `labels` and `ignoredChecks` belong only in the repository config. A key that the repository config holds, even with the default value, hides the global one.

The harness does not run your full test suite, so run it in CI. A repository that cannot select changed tests can set `testChanged` to its full test command.

| Field                         | Default         | Effect                                                                                     |
| ----------------------------- | --------------- | ------------------------------------------------------------------------------------------ |
| `agentTimeoutMinutes`         | `30`            | The limit for one agent call                                                               |
| `checkGraceSeconds`           | `60`            | The time to wait for checks to show on the base branch                                     |
| `checkIntervalSeconds`        | `60`            | The time between two reads of the checks                                                   |
| `checkTimeoutMinutes`         | `60`            | The limit for one wait for the checks                                                      |
| `checksTimeoutMinutes`        | `30`            | The limit for one check command of the local gate                                          |
| `cli`                         | from `PATH`     | What runs the agents: `pi`, `claude` (Claude Code) or `codex` (Codex CLI)                  |
| `commands`                    | none, required  | The shell commands `setup`, `format`, `typecheck`, `lint` and `testChanged`                |
| `commandTimeoutMinutes`       | `10`            | The limit for one `git` or `gh` command                                                    |
| `concurrency`                 | `1`             | The most issues that an agent works on at the same time                                    |
| `diffMaxChars`                | `60000`         | The maximum length of the diff that the reviewer reads                                     |
| `formatTimeoutMinutes`        | `1`             | The limit for one run of the format command                                                |
| `huntCap`                     | `1`             | The number of waiting ready issues below which the hunter hunts                            |
| `huntSeverity`                | `medium`        | The lowest severity, `high`, `medium` or `low`, that the hunter files                      |
| `ignoredChecks`               | `[]`            | Names of checks on the base branch that do not count                                       |
| `issueLimit`                  | `100`           | The issue limit for searches for new work, oldest first                                    |
| `keepRunDays`                 | `7`             | The number of days to keep the run files; `0` keeps them all                               |
| `labels`                      | see the details | The names of the labels that the harness reads and sets, with no `,` or `"`                |
| `logMaxChars`                 | `20000`         | The maximum length of the failed check logs for the fixer                                  |
| `maxCiFixes`                  | `5`             | The budget for check fixes per issue                                                       |
| `maxCommitFixes`              | `10`            | The budget for fixes of a commit that a git hook or `format` stopped                       |
| `maxPostApprovalReviewRounds` | `3`             | The budget for review rounds after an approval. It starts again at each approval           |
| `maxPreApprovalReviewRounds`  | `5`             | The budget for review rounds per issue up to the first approval                            |
| `models`                      | `null` per role | The model per agent role, with an optional CLI and thinking level; `reviewer` takes a list |
| `notesMaxChars`               | `10000`         | The maximum length of the notes file in an agent prompt                                    |
| `remote`                      | `origin`        | The git remote for the repository and the branches                                         |
| `setupTimeoutMinutes`         | `15`            | The limit for the setup command                                                            |

## Commands and options

| Argument                                      | Effect                                                                                                 |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `start`                                       | Start a run: claim issues, fix them and push them to the base branch                                   |
| `watch on\|off`                               | Switch watching of the going run                                                                       |
| `hunt on\|off [--severity high\|medium\|low]` | Switch hunting of the going run; `--severity` sets its hunt severity                                   |
| `init`                                        | Ask for the commands, write the config file with them, and install the skills                          |
| `uninstall`                                   | Remove repository setup and ask before deleting the config                                             |
| `clean`                                       | List the leftovers of closed issues, ask once and delete them                                          |
| `stop`                                        | Stop the going run after its current issues                                                            |
| `stop --force`                                | Stop the run after the running tool calls, waiting up to 60 seconds; uncommitted edits can be lost     |
| `status`                                      | Show the versions, the going run and the waiting, ready to resume, pending, blocked and running issues |
| `status --watch`                              | Keep the status on screen, also between runs; Ctrl+C exits                                             |
| `logs`                                        | Show the latest run log and follow it                                                                  |
| `workers`                                     | Show the workers of all your repositories and their runs; works outside a repository                   |
| `get [key]`                                   | Print the value of a config key, such as `labels.ready`, or the whole config                           |
| `set <key> <value>`                           | Change one config key; or give `--null`, `--default`, `--append <value>` or `--remove <value>`         |
| `context`                                     | Print the repository, host, remote, main worktree root and effective labels as JSON                    |
| `create-issue`                                | Create issues from a JSON plan on standard input, then start a run; for the skill                      |
| `hand-over`                                   | List, read and answer hand-overs from JSON on standard input; for the skill                            |
| `--watch on\|off`                             | With `start`: read the open issues again after each pass. On by default                                |
| `--hunt on\|off`                              | With `start`: hunt the repository for bugs. Off by default. Needs watching                             |
| `--cli pi\|claude\|codex`                     | With `start`: set the fallback CLI for new issues; explicit CLI prefixes in `models` still win         |
| `--hunt-severity high\|medium\|low`           | With `start`: file only hunt findings at this level and above, whatever the config says                |
| `--yes`                                       | With `clean`: delete without asking                                                                    |
| `--help`                                      | Show the option list                                                                                   |
| `--version`                                   | Show the next-issue version                                                                            |

## Links

- [What it does](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#what-it-does)
- [Which issues it takes](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#which-issues-it-takes)
- [Issue format](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#issue-format)
- [Requirements](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#requirements)
- [Set up and configure](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#set-up-and-configure)
- [Run it](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#run-it)
- [Stop a run](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#stop-a-run)
- [Safety](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#safety)
- [Retry an issue that waits for a person](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#retry-an-issue-that-waits-for-a-person)
- [Clean up](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#clean-up)
- [Skills](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#skills)
- [Run files](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#run-files)
