# next-issue

A small harness that works through the open issues of a GitHub repository with the pi, Claude Code or Codex CLI you have installed. Run it inside a git repository.

## Overview

The harness claims the oldest open issue with the `status:todo` label, marks it with a `machine:<hostname>` label that shows which machine works on it, and gives it its own git worktree and branch. An implementer agent does the work and the harness commits it. A reviewer agent judges the diff, and a fixer agent deals with any open finding, and the review runs again. With no open finding left, the harness rebases the change onto the base branch as one commit, pushes it there with no pull request and waits for the checks of that commit. On a red build the harness reruns the failed jobs of each failed workflow run once, and only a run that fails again goes to the fixer, whose fix lands the same way. When the checks pass, the issue is closed and gets `status:done`. When a budget runs out or the work cannot go on, the issue gets `status:needs-human` and goes to a person. Then the harness takes the next issue.

The harness is built for a flow with as few people in it as possible: people state the problem and make the decisions, and agents do the rest: the skills write the issue and the hand-over answer, and the harness does the work. [ADR 0002](https://github.com/ravshansbox/next-issue/blob/main/docs/adr/0002-humanless-flow.md) records this principle, its accepted risks and the setup it recommends.

```mermaid
flowchart TD
    claim[Claim the oldest status:todo issue] --> worktree[Add a worktree and branch]
    worktree --> implement[Implementer does the work, harness commits]
    implement --> review{Reviewer finds an open finding?}
    review -- yes --> fixReview[Fixer deals with the findings]
    fixReview --> review
    review -- no --> land[Rebase onto the base branch and push there]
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

You need Node 24 or later, git 2.40 or later, `gh` logged in with write access to the repository, a `remote` on GitHub and pi, the default CLI, set up with a model provider, or Claude Code, logged in, with `cli` set to `claude`, or Codex CLI, logged in, with `cli` set to `codex`. The config needs five required shell commands in `commands`: `setup`, which installs the dependencies (`true` when there is nothing to install), `format`, which writes the formatting (such as `cargo fmt` or `prettier --write .`), and the checks `typecheck`, `lint` and `test`, each of which fails on a problem. It also takes an optional `testChanged` command for the test check, which runs with no arguments and relies on the test runner to detect changed files, such as `vitest --changed`; the harness leaves the change uncommitted relative to the base for that check. When absent, the harness runs no local tests and leaves the full `test` command to CI, so local red–green verification of changed tests is lost. The harness runs `format` before each commit and the checks before each push, since no person checks the change, see [Local checks](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#local-checks). Format the base once before you start, or the first issue may reformat unrelated files. See [Requirements](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#requirements).

Set up the repository with `init`, which asks for the commands (see [Configuration](#configuration)), then run the harness inside it:

```bash
npx -y next-issue@latest start
```

Give an issue the `status:todo` label to have it picked up. See [Issue format](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#issue-format) for how to write one. `start` exits once the run has started in the worker. Follow the run with `npx -y next-issue@latest logs` and stop it with `npx -y next-issue@latest stop`, see [Stop a run](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#stop-a-run).

### Skills

`init` (see [Configuration](#configuration)) installs, in `.claude/skills/` for Claude Code and in `.agents/skills/` for pi and Codex, the `create-issue` skill, which writes an issue that the harness can claim, and the `answer-hand-over` skill, which helps you answer a hand-over. It installs them for the project only, in the main worktree, and removes next-issue copies from `~/.claude/skills/` and `~/.agents/skills/`. Run your Claude Code session from the main worktree, or from a linked worktree with `claude --add-dir <main-worktree>`, since a linked worktree may not load them. `start` updates an outdated copy and installs a missing skill. next-issue keeps its project skill folders in `info/exclude`; when git tracks them, `start` asks to untrack them and stages the removal for you to commit and push. See [Skills](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#skills).

## Configuration

To set up a repository, run:

```bash
npx -y next-issue@latest init
```

It asks in the terminal for the `setup`, `format`, `typecheck`, `lint` and `test` commands (with a root `package.json`, it first asks for the package manager and suggests `<pm> install` for `setup` and `<pm> run <name>` for `format`, `typecheck`, `lint` and `test` when the script is there), writes `.next-issue/config.json` with the defaults and these commands, replacing the file when it is there already, and installs the skills. A field that is not in the file keeps its default, except `commands`, which has none. To read or change one key, use `get` and `set`. See [Configuration](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#configuration) for the details.

| Field                   | Default         | Effect                                                                                               |
| ----------------------- | --------------- | ---------------------------------------------------------------------------------------------------- |
| `agentTimeoutMinutes`   | `30`            | The limit for one agent call                                                                         |
| `checkGraceSeconds`     | `60`            | The time to wait for checks to show on the base branch                                               |
| `checkIntervalSeconds`  | `60`            | The time between two reads of the checks                                                             |
| `checkTimeoutMinutes`   | `60`            | The limit for one wait for the checks                                                                |
| `checksTimeoutMinutes`  | `30`            | The limit for one check command of the local gate                                                    |
| `cli`                   | `pi`            | What runs the agents: `pi`, `claude` (Claude Code) or `codex` (Codex CLI)                            |
| `commands`              | none, required  | The shell commands `setup`, `format`, `typecheck`, `lint` and `test`, and the optional `testChanged` |
| `commandTimeoutMinutes` | `10`            | The limit for one `git` or `gh` command                                                              |
| `concurrency`           | `1`             | The most issues that an agent works on at the same time                                              |
| `diffMaxChars`          | `60000`         | The maximum length of the diff that the reviewer reads                                               |
| `formatTimeoutMinutes`  | `1`             | The limit for one run of the format command                                                          |
| `huntCap`               | `1`             | The number of waiting ready issues below which the hunter hunts                                      |
| `huntSeverity`          | `medium`        | The lowest severity, `high`, `medium` or `low`, that the hunter files                                |
| `ignoredChecks`         | `[]`            | Names of checks on the base branch that do not count                                                 |
| `issueLimit`            | `100`           | The issue limit for searches for new work, oldest first                                              |
| `keepRunDays`           | `7`             | The number of days to keep the run files; `0` keeps them all                                         |
| `labels`                | see the details | The names of the labels that the harness reads and sets, with no `,` or `"`                          |
| `logMaxChars`           | `20000`         | The maximum length of the failed check logs for the fixer                                            |
| `maxCiFixes`            | `5`             | The budget for check fixes per issue                                                                 |
| `maxCommitFixes`        | `10`            | The budget for fixes of a commit that a git hook or `format` stopped                                 |
| `maxReviewRounds`       | `5`             | The budget for review rounds per issue                                                               |
| `models`                | `null` per role | The model ID per agent role, for the CLI that runs                                                   |
| `notesMaxChars`         | `10000`         | The maximum length of the notes file in an agent prompt                                              |
| `remote`                | `origin`        | The git remote for the repository and the branches                                                   |
| `setupTimeoutMinutes`   | `15`            | The limit for the setup command                                                                      |

## Commands and options

| Argument                                      | Effect                                                                                         |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `start`                                       | Start a run: claim issues, fix them and push them to the base branch                           |
| `watch on\|off`                               | Switch watching of the going run                                                               |
| `hunt on\|off [--severity high\|medium\|low]` | Switch hunting of the going run; `--severity` sets its hunt severity                           |
| `init`                                        | Ask for the commands, write the config file with them and the defaults, and install the skills |
| `uninstall`                                   | Remove repository setup and ask before deleting the config                                     |
| `clean`                                       | List the leftovers of closed issues, ask once and delete them                                  |
| `stop`                                        | Stop the going run after its current issues                                                    |
| `status`                                      | Show the versions, the going run and the waiting and running issues                            |
| `logs`                                        | Show the latest run log and follow it                                                          |
| `workers`                                     | Show the workers of all your repositories and their runs; works outside a repository           |
| `get [key]`                                   | Print the value of a config key, such as `labels.ready`, or the whole config                   |
| `set <key> <value>`                           | Change one config key; or give `--null`, `--default`, `--append <value>` or `--remove <value>` |
| `context`                                     | Print the repository, host, remote, main worktree root and effective labels as JSON            |
| `--watch on\|off`                             | With `start`: read the open issues again after each pass. On by default                        |
| `--hunt on\|off`                              | With `start`: hunt the repository for bugs. Off by default. Needs watching                     |
| `--cli pi\|claude\|codex`                     | With `start`: set the fallback CLI for new issues; explicit CLI prefixes in `models` still win |
| `--hunt-severity high\|medium\|low`           | With `start`: file only hunt findings at this level and above, whatever the config says        |
| `--yes`                                       | With `clean`: delete without asking                                                            |
| `--help`                                      | Show the option list                                                                           |
| `--version`                                   | Show the next-issue version                                                                    |

After the run stops, use `npx -y next-issue@latest uninstall` from any worktree to remove the repository setup. It keeps `.next-issue/config.json` unless you answer `y` or `yes` in the terminal. It also keeps run history, worktrees, edited or tracked skills, and Git exclusions it cannot safely remove. It does not uninstall the CLI package.

See [Commands and options](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#commands-and-options) for the details.

## Links

- [What it does](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#what-it-does)
- [Issue format](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#issue-format)
- [Rules for the agents](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#rules-for-the-agents)
- [Stops for a loop](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#stops-for-a-loop)
- [Stop a run](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#stop-a-run)
- [Safety](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#safety)
- [Observability](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#observability)
- [Requirements](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#requirements)
- [Configuration](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#configuration)
- [Retry an issue that waits for a person](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#retry-an-issue-that-waits-for-a-person)
- [Skills](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#skills)
- [Commands and options](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#commands-and-options)
- [Watch for new issues](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#watch-for-new-issues)
- [Hunt for bugs](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#hunt-for-bugs)
- [Worker](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#worker)
- [Workers of all repositories](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#workers-of-all-repositories)
- [Development](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#development)
- [Releases](https://github.com/ravshansbox/next-issue/blob/main/docs/behaviour.md#releases)
