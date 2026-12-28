# next-issue behaviour

What the harness does, and what you need to know to run it. See the [README](../README.md) for the quick start, the config fields and the commands.

## What it does

The harness takes the open issues one by one, oldest first, and for each one:

1. Claims the issue and gives it its own git worktree and branch under `.worktrees/`. The `post-checkout` hook does not run when the harness creates this worktree or the hunt worktree, or for any later checkout that the harness does in them, so use the `setup` command to prepare them. The other Git hooks are skipped when the harness creates a worktree too. The issue branch is named after the issue number. When the default branch has that name, such as `42` for issue #42, the harness does not use it as the issue branch and the issue goes to a person.
2. A QA agent writes the tests first. An issue with no behaviour to test skips this step. The harness formats and commits the tests without running the git commit hooks, so a `pre-commit` hook that runs the tests does not stop them. The hooks still run on the implementer commit and on the commit that lands. The harness sees those tests fail before the implementer starts and pass before the review. It runs `testChanged` for this. The implementer and the reviewer get the end of the failing output, so no agent has to show a failing run.
3. An implementer agent does the work and the harness commits it. When a git hook or the `format` command stops a commit, a fixer agent repairs it. The commit keeps its subject, unless a `prepare-commit-msg` or `commit-msg` hook failed: then it takes the subject of the fixer. Preparing the fixer and checking what it changed leave staged submodule revisions intact, even if their checkouts are still on the old revisions. When the implementer finds the issue already done, a reviewer checks that claim and, when it agrees, the harness closes the issue with nothing landed. When the QA agent committed tests that the harness did not see fail, those tests are reviewed and landed as the change instead. When the implementer finds the issue already done and the harness saw the tests fail, those tests do not land. When the implementer asks questions, the harness puts them in the hand-over comment and under `Open questions` in the issue body. Each question runs from its `question:` line to the next marker line, such as `question:`, `commit:` or `summary:`, or to the end of the reply. Blank lines and code blocks do not end it, so closing text after the last question shows too. The implementer keeps a plan of its steps, and the harness copies it as a task list to the `Plan` section of the issue body while the agent works, so you can follow its progress. A retry or a resume continues the same plan, and a completed step stays ticked even if the agent drops it. When the harness discards the work of an agent that failed briefly or asked questions, it unticks the steps of that attempt. The harness replaces only the task lines between that heading and the next one, and leaves the rest of the body as it is. When it cannot publish the latest plan, it keeps it in `.next-issue/plan-<number>.md` for the next run. It does not update the plan when the body was last changed by a person without write access.
4. A reviewer agent judges the diff. A fixer agent deals with the findings, and the review runs again.
5. The harness merges the base branch into the change, squashes it into one commit, runs your checks and pushes the commit to the base branch, with no pull request. It pushes the exact commit that passed the checks, so a commit added in the issue worktree after them does not reach the base branch with that push. When the issue finishes, the harness removes the worktree and deletes the issue branch, which discards such a commit unless a later push of a fix included it, so keep it on another branch. A revert likewise pushes only the revert commit that the harness made. Before the change is first pushed to the base branch, when an agent changes the code during this step, such as to resolve a conflict or fix a failed check, format command or git hook, the reviewer reviews the change again before the push. This counts towards `maxReviewRounds`. An approval applies only to the reviewed commit: the harness reviews another commit on the issue branch before landing the change, such as one a person added, including one added while the change waits for another issue to land, even when a resumed run merges a newer base branch first. A repair after the checks fail on the base branch, and any further fix made while landing that repair, runs your local checks but gets no fresh reviewer approval. From the subject of each commit, the harness removes the square brackets of the GitHub skip instructions `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]` and `[actions skip]`, in any letter case, and keeps the words, so the workflows still run.
6. It waits for the checks of that commit. Time that the computer is asleep between two reads of the checks does not count towards `checkTimeoutMinutes`. It reruns failed jobs once, then gives the failure to the fixer. A commit with no checks passes. A GitHub Actions job that exceeds its time limit, such as `timeout-minutes`, counts as failed although GitHub reports it as cancelled: the harness reads the annotations of each cancelled job to tell, and gives the fixer the end of the log of that job. Its workflow run stays cancelled when a person or a newer push cancelled another of its jobs. When the checks of the commit are cancelled, for example because a newer push cancelled them, and the head of the base branch is a newer commit that contains it, the harness waits for the checks of that head instead, and again when they are cancelled and the base branch has moved once more. The change passes when those checks pass and the base branch still holds the landed change. When they pass but the change was reverted, even if a later commit edits the same lines, the issue goes to a person with the reason `change reverted`, the harness puts the change back on the issue branch so a retry can land it again, and the run goes on. The same happens when the checks of the commit itself pass, or it has none, and a newer head of the base branch no longer holds the change because it was reverted. Otherwise, such as when the checks fail, time out or are missing, the issue goes to a person without a revert or a fix. A workflow run that waits for a deployment approval passes when GitHub lists at least one of its jobs that is not in `ignoredChecks` and all such jobs have completed successfully. When GitHub lists only ignored jobs, such as for a separate deployment workflow, the harness keeps waiting. If the wait times out, the issue goes to a person and the base branch stays unsettled. When a job in `ignoredChecks` fails and GitHub cancels another job of its workflow run, or skips one that started after a failed job ended, the issue goes to a person. When the base branch already holds the fix for the failed checks, for example because you pushed the same fix while the fixer worked, the harness waits for the checks of the head of the base branch in the same way. When they pass and the base branch still holds the landed change, it keeps the change and finishes the issue. Otherwise the issue goes to a person with the reason `empty change`, and the harness reverts the landed change unless it is already reverted. When someone reverts the landed change while the fixer works and the fix still changes something after the merge of the base branch, the harness does not push the fix. The issue goes to a person with the reason `change reverted`, the change and the fix are both on the issue branch so a retry can land them together, and the run goes on.
7. When the checks pass, it closes the issue and sets `status:done`.

When a budget runs out or the work cannot go on, the harness pushes a revert of any change it landed on the base branch, the issue goes to a person, and the harness takes the next one. A single failed issue never ends the run, also when the checks on the base branch fail for a reason the change did not cause. It does not revert when it cannot tell whether a change is on the base branch or whether its checks pass. When it cannot read the checks of a landed commit, including a fix for failed checks, or the checks pass or there are none but the base branch no longer contains the landed commit or it cannot read the base branch to look for a revert, it keeps every landed commit and hands the issue over.

When a later edit on the base branch conflicts with such a revert, the fixer is called to resolve the conflict, once for each commit that conflicts: it removes the failed change and keeps the later edits. This does not count towards `maxCiFixes`. The harness then pushes the revert as it pushes a clean one, with no local checks and no review. A clean revert calls no fixer. A conflicting file can hold no conflict marker, such as a deleted, renamed or binary file. The fixer resolves it by changing or deleting it. The revert fails, nothing is pushed and the hand-over comment says so when the fixer fails, leaves a conflict marker, leaves such a file as it is or keeps the whole change. The landed commits then stay on the base branch, which is unsettled.

The base branch is unsettled when such a hand-over leaves a change, a push or a revert on it that the harness could not check or confirm, such as a revert that failed. The run goes on with other issues: it implements and reviews them, but lands none of them, also after a restart. Such an issue stops with the reason `base unchecked`. Landing can resume when the handed-over issue resumes and checks the base branch, or a person with write access gives it up with the skip label. The run tries a stopped issue again as soon as no other issue leaves the base branch unsettled, and each later watch pass tries it again. See [Retry an issue that waits for a person](#retry-an-issue-that-waits-for-a-person).

When the harness cannot post the comment of a commit, a review or a disputed or settled finding, it logs `comment.fail`, does not post it again and carries on.

When an agent commits or otherwise moves HEAD, the harness pushes nothing, keeps the worktree as it is and hands the issue over. It does the same when the agent then fails, and the hand-over also gives that failure. An account error still ends or pauses the run instead.

When you close an issue or add the `status:blocked` label while the harness works on it, the harness reads this after the local checks and before each push, and pushes nothing. A closed issue is cleaned up like any closed issue. A blocked issue keeps its branch, saved state and uncommitted edits, and a run resumes it once you remove the label. That resume can delete the uncommitted edits, so save any you need first. An agent that is already running is not stopped, and a change made between the read and the push can still land. When the harness cannot read the issue, it does not push. Once a commit of the issue is on the base branch, neither action stops the checks, repair or revert of that commit in the current run. If that run stops first, a later run leaves them undone.

When the `setup` command fails or times out at the start of two different issues in a row, the harness hands both over, claims no further issue and ends the run, also when it watches. A setup that passes starts the count again. Issues that are already being worked on carry on.

The harness runs the git and `gh` commands for the change itself. It works in its own worktrees, and fast-forwards your local base branch when that is safe. These `git` commands, and the git hooks that they run, use `submodule.recurse=false`, whatever your git config says; your config stays as it is. `git fetch` and `git push` are the exceptions: they follow your git config, so they fetch, check and push submodule commits as usual. When an agent stages a submodule revision, the commit holds that revision, even if the submodule checkout is on another one. After the commit, if the submodule checkout is still on the previously committed revision, the harness checks out the new one, so a later commit keeps it. It leaves a checkout on any other revision as it is. If the checkout fails, for example because of an uncommitted edit, the harness only moves the submodule `HEAD` to the new revision and keeps the files. If the submodule does not have that revision at all, a later commit can put the old one back.

## Which issues it takes

An issue is ready when it:

- is open and has the `status:todo` label;
- has no `status:in-progress`, `status:in-review`, `status:done`, `status:needs-human` or `status:blocked` label;
- is not blocked by an open issue;
- has no `machine:<hostname>` label of another machine.

The harness adds a `machine:<hostname>` label to each issue it claims. The hostname is in lower case. GitHub allows 50 characters in a label name, so a hostname longer than 42 characters is cut to its first 33, followed by `-` and an 8-character hash of the whole hostname. A later run resumes an issue that stopped part way. A machine that finds the label of another machine while it claims an issue leaves the issue to it. When two machines add their labels at the same time, the one that added its label first works on the issue and the other removes its own label. The labels are not a lock: a machine can still miss a label that another adds, or that GitHub shows, after it read the labels, and then both work on the issue.

To close a parent issue once its sub-issues are done, mark it as blocked by each of them and give it `status:todo`.

`concurrency` sets how many issues agents work on at the same time. Changes land one at a time. An issue frees its slot while it lands, and the harness then lists the open issues again, so an issue filed during a run can start before the landing ends. `start` on a going run makes it list the open issues at once and refresh the queue that `status` shows, even when all slots are busy. Claiming an issue still requires a free slot.

## Issue format

An issue reads best with these sections, in this order:

1. `Problem`
2. `Context and findings`
3. `Decisions`
4. `Acceptance criteria`
5. `Out of scope`
6. `Open questions`

The title of an issue that the `create-issue` skill or the hunter files is a conventional commit subject, `<type>(<scope>): <what changes>`, with the scope optional and `!` for a breaking change.

The harness does not reject an issue without this format or title. The `no-failing-test` label skips the QA agent, but not the review or the checks.

## Requirements

- macOS or Linux
- Node 24 or later
- git 2.40 or later
- `gh`, logged in with write access to the repository
- a `remote` on `github.com` or a GitHub Enterprise host; its URL may still hold the old name of a renamed or transferred repository, as the harness asks GitHub for the current name; an SSH URL may name a host alias from your SSH config, spelled as in its `Host` line, capital letters included
- one of these agent CLIs on `PATH`, logged in or set up with a model provider: [pi](https://github.com/earendil-works/pi), Claude Code (`claude`) or [Codex CLI](https://github.com/openai/codex) (`codex`); with no `cli` set, the first of `pi`, `claude` and `codex` on `PATH` is the default

## Set up and configure

`npx -y next-issue@latest init` asks for your commands, writes `.next-issue/config.json` and installs the skills. Run it in a terminal. It replaces an existing config file with one that holds only your commands.

When you give an empty answer for a required command with no suggestion, `init` leaves that command out, asks the next question and names the missing commands at the end. It still installs the skills, and the [`set-up-repository`](#skills) skill can add the missing tools. `start` refuses to run, and names every missing command, until you set each one, such as with `npx -y next-issue@latest set commands.lint oxlint`. `set` saves a command while others are still missing.

The [README](../README.md#configuration) lists the config fields. Read or change one with `get` and `set`. An unknown field or a wrong value stops the run. A change applies during a going run, with no restart: the worker rereads the file before each claim, hunt and watch pass. An issue in progress keeps the config it was claimed with. A lower `concurrency` stops no issue in progress. A change to `remote` or `keepRunDays` applies from the next run. A value given with `--cli`, `--hunt-severity` or a later switch stays over the config. When the changed file is invalid, the run logs a `config.invalid` warning with the error and keeps the last valid config.

### Global preferences

`~/.config/next-issue/config.json` is optional and holds settings for all your repositories, such as:

```json
{ "cli": "claude", "models": { "reviewer": "claude:opus:high" } }
```

It takes every field of the repository config except `commands`, `remote`, `labels` and `ignoredChecks`. It does not replace `init`: each repository still needs its own config with its commands.

For each setting, the first of these wins:

1. a run flag or switch, such as `--cli` or `hunt on --severity`
2. the repository config
3. the global file
4. the built-in default, or for `cli` the detected CLI

With no `cli` set, the default is the first of `pi`, `claude` and `codex` that is an executable on the `PATH` of the process that reads the config, whatever the order of the directories. It is detected at each read and never saved, so installing or removing a CLI can change it. A configured CLI that is not installed is not replaced. With none of the three on `PATH`, `get` shows no `cli`, the other config commands work, and a run that needs the default fails with an error that names the three.

`models` is merged role by role: a role set in the repository replaces only that role, and `null` there hides the global setting of that role. `get` prints the merged values and copies nothing into the repository config.

`get` and `set` take `-g`, or `--global`, to work on the global file only, also outside a repository:

- `set -g <key> …` creates the file if it is missing and keeps its other settings. It refuses the repository-only keys. It writes through a link to the file, and refuses a link whose target is missing. `set -g <key> --default` removes the global value, so a repository without its own uses the built-in one.
- `get -g` prints only what the file holds, and `{}` when there is no file. `get -g <key>` fails when the file does not hold the key.

In a repository, `get --show-origin` prints one line for each effective setting and model role, as `<source>`, a tab and `<key>=<value>`. The source is `repository`, `global`, `built-in` or, for a `cli` that no config sets, `auto-detected`. With a key, it prints only that setting, or the settings of that group. It does not go with `--global`.

A repository config that holds a key keeps that value, even when it equals the default. A config that an earlier `init` wrote holds every default, with `null` for each model role, so it inherits nothing until you remove the keys, such as with `npx -y next-issue@latest set cli --default`. `--default` removes the key from the repository config, so the global or built-in value, or the detected CLI, applies. The required commands have no default.

A global file that is not valid JSON, or holds an unknown field, a repository-only field or a wrong value, stops `start` with an error that names the file. During a run, the worker rereads it together with the repository config, under the same rules.

### Local checks

No person checks a change before it lands, so the config must hold these shell commands in `commands`:

| Command       | Purpose                                                                   |
| ------------- | ------------------------------------------------------------------------- |
| `setup`       | Installs the dependencies; use `true` when there is nothing to install    |
| `format`      | Writes the formatting; it runs before each commit that can reach the base |
| `typecheck`   | Fails on a problem; runs before each push                                 |
| `lint`        | Fails on a problem; runs before each push                                 |
| `testChanged` | Fails on a problem; tests the uncommitted changes; runs before each push  |

`setup` and the check commands run in `bash -c` with the environment of the harness and read no shell profile, so they find the same tools in the same `PATH` order. To load a profile in `setup`, set it to `bash -lc '<command>'`.

Two differences apply to a command that runs in a worktree of the harness, including git hooks and agents: a `PATH` entry `<main worktree>/<folder>/node_modules/.bin`, such as the one `npx` adds, is replaced in its place by the same folder of that worktree. So a tool named directly, such as `prettier`, is the version that the branch installs. Such a command also does not inherit `INIT_CWD` or `npm_config_user_agent` from the harness. Yarn 1 and Bun would keep the `INIT_CWD` set by `npx`, and Bun would keep the npm user agent instead of setting its own. Other npm settings, such as `npm_config_registry`, still reach the command.

A Python virtual environment of the main worktree is treated the same way. When `VIRTUAL_ENV` points inside the main worktree, such a command does not inherit it, and the `PATH` entry `$VIRTUAL_ENV/bin` is replaced in its place by the `bin` folder of the same environment folder in the worktree. So `setup` must create the environment in the worktree, for example `python3 -m venv .venv && pip install -e .`: `pip install -e .` alone no longer finds the `pip` of the main worktree. An environment outside the main worktree stays in `VIRTUAL_ENV` and `PATH` unchanged.

Only `testChanged` sees the issue changes as uncommitted; `typecheck` and `lint` run against the committed tree, including any temporary commit of `setup` output made for the local checks before landing. The harness does not run the full test suite, so CI must run it. A repository that cannot select changed tests can set `testChanged` to its full test command.

In a worktree of the harness, it discards changes that the `setup` command makes to files that git does not ignore, including commits, so they do not land. Ignored files, such as `node_modules`, stay.

Files that git ignores do not land. The reviewer is told which ignored paths the QA agent, implementer and fixer created, with a new wholly ignored folder as one line, including files that a later agent adds to it. The list holds at most 200 paths, taken in turn from each folder, and says how many are left out.

Format your base branch once before you start, or the first issue may change unrelated files.

### Agents

- The `cli` field, or `start --cli`, picks the agent CLI.
- Claude Code agents run without background tasks, so a command cannot outlast the final reply through the `run_in_background` option of the Bash tool.
- `models` sets a model per role: `default`, `qa`, `implementer`, `reviewer`, `fixer` and `hunter`. A role with no setting uses `default`.
- A setting is `<model>`, `<model>:<thinking>`, `<cli>:<model>` or `<cli>:<model>:<thinking>`. Without `:<thinking>`, the CLI picks the thinking level. In a pi setting, with or without the `pi:` prefix, the last part is a thinking level only when pi supports it; otherwise the whole ID goes to pi.
- A leading `pi:`, `claude:` or `codex:` always names the CLI, and takes precedence over `cli` and `start --cli`.
- `models.reviewer` and `models.hunter` also take a non-empty list of settings. See [Several reviewers](#several-reviewers) and [Several hunters](#several-hunters).
- Amazon Bedrock model IDs and ARNs work with `claude`, with or without `:<thinking>`. When `cli` is not `claude`, add the `claude:` prefix. A model counts as one when it starts with `arn:`, `anthropic.` or a region part and `anthropic.`, such as `us.anthropic.`.
- When the QA, implementer, reviewer or fixer agent fails with a request timeout, a failed fetch or an interrupted stream, the worker waits 5 seconds, puts the worktree back as it was before the call and runs the agent once more. The failed try spends no budget. A second failure hands the issue over. The hunter and the hunt judge are not retried this way. Ignored files, edits inside submodules, and sockets and named pipes inside nested checkouts are not put back.
- The agents read the project instructions that their CLI finds. `AGENTS.md` works with all three CLIs. In Claude Code, a `CLAUDE.md` takes precedence, so import `AGENTS.md` from it to keep both.
- `.next-issue/notes.md` carries short lessons from one issue to the next.

### Several reviewers

The order of a `models.reviewer` list matters: the last setting only judges, and the others review. Build the list with `set models.reviewer --append <model>`, which adds at the end. The appended model judges only when the resulting list holds at least two models. Edit the config file to reorder a list.

`--append` and `--remove <model>` work on `models.reviewer` and `models.hunter`, also with `-g`, where they change the global file only and copy no model into it. `--append` adds a model at the end of the list, turns a single setting into a list of the old model and the new one, and starts a list when the setting is `null` or missing. It refuses a model that is set already. `--remove` keeps the order of the other models, deletes the key with the last model and refuses a model that is not set. `set models.reviewer <model>` still replaces the whole setting with one model.

| List                                     | Who reviews      | Who judges |
| ---------------------------------------- | ---------------- | ---------- |
| `["opus"]`                               | `opus`, as alone | nobody     |
| `["sonnet", "opus"]`                     | `sonnet`         | `opus`     |
| `["sonnet", "codex:gpt-5:high", "opus"]` | the first two    | `opus`     |

```json
{ "models": { "reviewer": ["pi:openai/gpt-5:high", "claude:opus:high"] } }
```

A list with one entry works as a single setting. With more entries, a review round runs like this:

1. All reviewers run at once. When there are two or more, each knows its number, but sees no other review of this cycle.
2. When there are two or more reviewers and one has a finding, all run once more at once. Each gets all the first verdicts by reviewer number, without model names, and keeps, revises or withdraws its own findings.
3. When the last verdicts of the reviewers hold no finding, the change is approved and the judge does not run. Otherwise the judge gets the diff and those verdicts by reviewer number, without model names. It upholds, rejects, merges or re-rates the findings, and is told to add none of its own.

Only the findings of the judge count as open, under the severity rules of a single reviewer. When none is open, the change is approved.

When a reviewer or the judge fails, times out or gives no verdict, the issue is handled as when a single reviewer does, and nothing is approved. The harness waits for the other reviewers to end before it cleans up.

Finished reviews are kept in the state of the issue, also across a restart of the worker. The next try of the same review round, such as one after a quota limit, calls only the reviewers and the judge that have not given a verdict. The reviewers all run again when the head commit of the issue branch, the issue title or body (apart from the `## Plan` heading, its tasks and blank lines), the comments given to the reviewer or the `models.reviewer` setting has changed. Kept reviews are not reused in a later review round, and are dropped when an agent changes HEAD.

The review comment on GitHub heads each reviewer with its model and thinking level, such as `Reviewer · gpt-5 · high` for one reviewer, and `Reviewer 1 · gpt-5 · high` and so on, in list order, for several. When the judge runs, the comment names the reviewers, then shows only the verdict and findings of the judge under a heading such as `Judge · opus · high`. The agents do not see these models and levels in one another's reviews.

The heading of a comment that reports a commit of the QA agent, the implementer or a fixer, and the fixer comment for disputed or settled findings, also shows the model and thinking level of the invocation that produced it, after the outcome with a middle dot, such as `### next-issue · Implementer: committed` followed by `opus` and `high`. A later fixer invocation with other settings shows its own values. A value that is unknown is left out: a thinking level that no setting names, or a model that neither the setting nor the CLI names. When neither is known, the heading ends with the outcome. The `Reviewer` and `Judge` headings of a review comment follow the same rules. A model on GitHub uses a readable name: a Bedrock inference profile ARN is shown by its profile name, without the full ARN or its account id. An ARN with no readable profile name is left out like an unknown model. The same rules apply to hunted issue bodies.

The reviewers and the judge together count as one of `maxReviewRounds`. After a fix, the next round starts with the reviewers again on the new diff.

The check of an issue that the implementer finds already done uses only the first entry.

### Labels

The `labels` field renames these labels. An empty `labels.ready` makes the harness claim every open issue that no other label holds back.

| Field        | Default              | Meaning              |
| ------------ | -------------------- | -------------------- |
| `ready`      | `status:todo`        | Ready to claim       |
| `inProgress` | `status:in-progress` | Being worked on      |
| `inReview`   | `status:in-review`   | In review            |
| `done`       | `status:done`        | Done                 |
| `needsHuman` | `status:needs-human` | Waiting for a person |
| `skip`       | `status:blocked`     | Never claim          |
| `hunt`       | `source:hunt`        | Filed by the hunter  |

## Run it

`npx -y next-issue@latest start` starts a run and exits. The run goes on in a background worker, one per repository. When a run is going already, `start` updates its settings and starts no second run.

A worker with no run exits once 30 seconds have passed since it started or its last client disconnected. A worker that must restart for a newer version does not wait.

Follow a run with `logs`, and check it with `status`. `logs` prints a field that holds an object as compact JSON and, as with a long text field, cuts it to 120 characters, ending in `...`. `workers` lists the workers of all your repositories.

`status` prints the status once. In a terminal, `status --watch` keeps it on screen and redraws it in place every second. Between runs, also after the worker stops, it shows `no run is going in this repository`, and it shows the next run of the repository when that starts. It cuts off what does not fit on the screen. Press Ctrl+C to exit; the run and its settings stay as they are. An open `status --watch` counts as a client, so a worker with no run does not exit while it is open.

While a run is going, `status` and `workers` show `model:` with `models.default` as the worker last loaded it, which the next issue uses; an issue in progress can still use an older one. It follows the `cli:` line, or the `next cli:` line when there is one. It leaves out the CLI prefix when it names the CLI on the `cli:` line. With no default model, there is no `model:` line.

While a run is going, `status` and `workers` list the ready issues that no run has claimed: `pending` names the unblocked ones and `blocked` names the blocked ones with their open blockers. Both are as of the last read of the open issues, and an issue leaves them when the run starts work on it. Each line lists issues oldest first. It names all of them when there are at most 5, and otherwise the oldest 4 and the number left out, shown as a minimum such as `96+ more` when the search reached `issueLimit`. Issues with saved state on this machine are not listed. A blocker is left out when it cannot be read.

When npm has a newer version, the worker moves the run to it between issues. While the newer version rejects the repository or global config, the worker stays on its version and writes the reason to `.next-issue/worker.log`. A run that ends because setup failed for two issues in a row does not move, and the new version does not start it again.

Time that the computer is asleep does not count towards the limits of agents and commands.

When the agent CLI cannot run because of the account, such as a login, billing or usage limit problem, the run ends and hands no issue over for it. A model that Claude Code reports as not found or not available also ends the run. A watching run waits out a rate limit or an overloaded service. With pi and Codex, the harness recognises only these two, and treats other account problems as a failed issue.

When the CLI of an agent that works on an issue is not on `PATH`, the run ends as failed, also when it watches, and its error names the CLI. It hands no issue over and claims no further issue. The next run resumes the claimed issue.

The same applies when a `models` setting has a model ID or a thinking level that the harness rejects for the CLI of that agent, such as a pi model ID with `--cli claude`: the error names the model. Correct the setting before the next run.

The run also ends this way when the CLI of an agent that works on an issue exits with an error before its session starts, such as pi with a mistyped model ID: the error holds the message of the CLI. An agent that fails after its session started is treated as a failed issue.

### Watch for new issues

Watching is on by default: the run reads the open issues again after each pass, and waits when there is nothing to do. With `--watch off`, it does one pass and ends. Switch it on a going run with `watch on` or `watch off`. `watch off` also turns hunting off.

When the connection to GitHub drops during a `gh` call, a `git fetch` or a `git ls-remote`, the harness tries it up to 3 times, waiting a little longer each time. Other errors, such as a missing remote ref or a refused login, fail at once. `git push` is not retried this way.

A revert waits out a lost connection. When reading or pushing the base branch fails with a network error during a revert, the worker waits 30 seconds and tries again, with no limit, until the connection returns or the run stops. This needs no restart. After a revert push fails, the worker reads the remote base branch before it pushes anything else: when the revert is there, it records it and pushes no second revert, and when it is not, it makes the revert again. While it cannot read the remote, it keeps the revert saved as uncertain and pushes nothing. When the remote denies permission for the revert push, for example with a 403 or a branch protection rule, the worker does not try again and changes no permissions. The hand-over comment gives the error of git, and the landed commits stay on the base branch. A connection that stays lost after the revert has reached the base branch, while the harness updates your local base branch, is not waited out: after 3 tries of the fetch the run halts and hands the issue over, and the issue resumes after an answer or once the `status:needs-human` label is off.

When a temporary GitHub outage prevents a check before claiming an issue, such as reading its blockers or checking that it is still open, the run logs the error and leaves the issue unclaimed. A later watch pass can try again. A read that fails for another reason is not retried on later passes of the same run.

When an issue fails and the run cannot hand it over because it cannot reach GitHub, a watching run resumes the issue once it can reach GitHub again. When the harness keeps the worktree for the hand-over, because the branch cannot fast-forward or an agent changed `HEAD`, and GitHub drops before `status:needs-human` is set, the issue instead waits for a comment from a person with write access. An issue that it cannot hand over for another reason is not tried again in the same run.

### Hunt for bugs

Hunting is off by default. Turn it on with `start --hunt on` or `hunt on`, which also turns watching on. While fewer than `huntCap` issues are ready, a hunter agent looks for bugs and files them as ready issues with the `source:hunt` label. A run claims them with no check by a person, as soon as it has a free slot: it does not wait for its other issues to end.

`huntSeverity` or `--hunt-severity` sets the lowest severity that it files. Before the hunter applies this threshold, it assesses the likely exposure, the user impact and the available workarounds. Losing work in normal use is high, while a rare configuration or a cosmetic wrong result alone is not. It skips a finding below the threshold instead of raising its severity. The built-in instructions also make it explain the supported workflow and the expectation that the failure violates, skip proposed enhancements without such evidence, and check related paths for the same cause before it files separate reports. To give the hunter your own instructions, write `.next-issue/hunt.md`.

A single-hunter issue body names the hunter's model and thinking level, on a `Hunter` line such as `Hunter · opus · high`, with no judge entry. An unknown value is left out, and the line stays as a bare `Hunter` when neither is known. In a panel hunt, the harness adds a line for each hunter that took part and for the judge, such as `Hunter 1 · opus · high` and `Judge · sonnet · max`, before it files each approved issue. It numbers the hunters only when two or more took part. A hunter that did not run, such as one that hit a quota limit, gets no line. The pending judgement keeps the names of the participating hunters and the judge across a restart that only files approved issues.

After a hunt that files nothing, a watching run skips the next hunts while the base commit, the minimum severity, the text of `.next-issue/hunt.md`, the CLI and the hunter model (`models.hunter`, else `models.default`) stay the same. A change to any of them makes it hunt again at the next hunt, which can still wait up to 10 minutes. A change in the number of ready issues does not.

Before the hunter starts, the harness runs the `setup` command in the hunt worktree when it has just created that worktree, or when `setup` has not yet passed there for the current base commit in this run. A skipped hunt runs no `setup`. As in an issue worktree, changes to files that git does not ignore are discarded and ignored files stay. When `setup` fails or takes longer than `setupTimeoutMinutes`, the hunter does not start, the run log records `setup.fail`, the run goes on and the next hunt runs `setup` again. Such a failure does not count towards the two failed setups that end a run.

### Several hunters

The order of a `models.hunter` list matters: the last setting only judges, and the others hunt. `set models.hunter --append <model>` adds at the end. The appended model judges only when the resulting list holds at least two models. See [Several reviewers](#several-reviewers) for `--append` and `--remove`; edit the config file to reorder a list.

| List                                     | Who hunts        | Who judges |
| ---------------------------------------- | ---------------- | ---------- |
| `["opus"]`                               | `opus`, as alone | nobody     |
| `["sonnet", "opus"]`                     | `sonnet`         | `opus`     |
| `["sonnet", "codex:gpt-5:high", "opus"]` | the first two    | `opus`     |

A list with one entry works as a single setting: that hunter files the issues itself. With more entries:

1. The hunters run at once on the same base commit, each in its own hunt worktree with the same setup and cleanup as a single hunter. They report candidates with their evidence and file nothing. When one fails for a reason other than a quota limit, the hunt fails.
2. With no candidates, there is no debate and no judgement. With candidates and at least two hunters that reported, they debate once, at once: each gets all findings by hunter number, without model names, challenges the others and keeps, revises or withdraws its own. With one hunter, its findings go straight to the judge.
3. The judge gets the findings and arguments, resolves disagreements, combines duplicates, ranks the supported bugs and returns those it approves. The judge files nothing. The harness files the approved issues, with the same duplicate check, labels, `huntSeverity` and free places below `huntCap` as a single hunter. When the judge's reply holds no list of approved issues, the hunt fails and the next one asks the judge again.

A rate limit or an overloaded model counts as a quota limit. The model then waits until the reset time that the CLI reports, which only Claude Code does, else 1, 2, 3, 5 and then 10 minutes. A success resets this wait. A limited hunter is left out of the search or the debate, and the judge never hunts in its place. When all hunters are limited, the hunt is skipped and does not count as finding nothing.

A hunter that found nothing, or whose findings the judge rejected, skips the unchanged inputs while the other hunters can still search them. When the judge approves an issue, the hunters that reported candidates search again at the next hunt.

The findings and arguments that await the judge are kept in `.next-issue/hunt-judgement.json`, also across a restart of the worker, until the judge approves nothing or the approved issues are filed. The next hunt then runs the judge alone or, once it has approved, only files the rest, without filing an issue twice. Approved issues beyond the free places at the time of judgement are not filed; approved issues that wait for a free place at a later hunt are kept. A judge's quota wait is kept in the same file. Kept findings and skipped searches are dropped when the base commit, the minimum severity, the text of `.next-issue/hunt.md`, the CLI or the list changes. A damaged file is logged as `hunt.judgement.invalid` and dropped. The hunters' waits and the skipped searches are not kept across a restart.

## Stop a run

`npx -y next-issue@latest stop` lets the run finish the issues it holds, then ends it. Until it ends, `status` shows `state: stop scheduled (run start to cancel)`, and `start` cancels the stop and applies its flags to the run. `watch on`, `hunt on` and the `start` that `create-issue` runs do not cancel it. `start` does not cancel an upgrade; when you cancel a stop that replaced an upgrade, a watching run schedules the upgrade again.

When a run ends after your `stop`, the harness removes the repository's hunt worktrees under `.worktrees/`, with their uncommitted and ignored files, and keeps all branches and other worktrees. A hunt worktree that git cannot remove, such as a locked one, stays and is recorded as `hunt.worktree.kept` in the run log. From then on, `start` can no longer cancel the stop. The hunt worktrees stay when you cancel the stop before that, when the run crashes, and when it ends without your `stop`, such as for an upgrade, a halt or a finished `--watch off` pass.

To stop at once, send `SIGTERM` to the worker. Its process id is in `.next-issue/worker.log`. The next run resumes the stopped issues, but an agent's uncommitted edits can be lost. When the stop or a usage limit interrupts the fixer during a merge of the base branch and the issue branch is already pushed, the next run drops that unfinished merge before the `setup` command and merges again. When a push of the issue branch fails after the harness squashes it, the next run retries the push of the squashed branch only when the local branch still holds the squashed commit and the remote branch still holds the commit the harness pushed from; when either moved on its own, the harness does not overwrite it.

## Safety

- Every agent can run any shell command with your rights, anywhere on your machine, with no permission prompts. Run the harness in a container unless you accept this.
- Agents get the text of an issue only when its title and body were last changed by a person with write access. Otherwise the issue goes to a person.
- Agents get only the comments of people with write access.
- Anyone with write access can give instructions to the agents. Agents can also read other text by themselves, such as linked issues.
- No person checks a change before it lands. Set up strict checks, and consider a different model for the reviewer in `models`.

See [ADR 0002](adr/0002-humanless-flow.md), [ADR 0006](adr/0006-trust-in-github-text.md) and [ADR 0007](adr/0007-agent-isolation.md).

## Retry an issue that waits for a person

A handed-over issue gets `status:needs-human`, and a comment that gives the reason. When the harness resumes an issue whose earlier hand-over failed before it reached GitHub and then fails again, the comment gives the earlier reason and the new failure, with its note about the base branch, when they differ. Its branch stays, so you can inspect it. The harness usually removes the worktree, but keeps it in some cases, such as when it holds uncommitted changes.

When the `setup` command fails or times out, the comment names the machine and, after a failure, the exit code. It does not give the output of the command. Look for the `setup.fail` event in `.next-issue/worker.log` in the main worktree of that machine. That log cuts long output; the run log in `.next-issue/runs/` holds up to the last 2000 characters of the error output.

To retry it, do one of these:

- answer with a comment on the issue, from an account with write access;
- take the `status:needs-human` label off;
- ask your coding agent to use the `answer-hand-over` skill.

The next run carries on from where the issue stopped, with fresh budgets. When the retry is stopped, such as by a usage limit, the resumed run keeps your answer until the next hand-over. When a change of the issue is on the base branch, the harness reads the checks of that commit before it lands a commit you added to the issue branch, even if the retry is stopped and resumed in between.

A merge conflict in a file that holds no conflict marker, such as a deleted, renamed or binary file, is handed over before any agent resolves it. When you answer with a comment and no commit of the issue is, or may be, on the base branch, the fixer gets your answer, resolves the conflict and the reviewer reviews the result before it lands. Without an answer, the issue is handed over again.

When the previous run stopped during a revert, the next run puts the reverted change back on the issue branch before it merges a newer base branch. Only the machine that claimed the issue can retry it.

Uncommitted changes in the kept worktree, yours included, carry on with the issue while no commit of the issue is, or may be, on the base branch. Once the implementer has finished, the harness commits them to the issue branch without git hooks before the `setup` command, and the reviewer judges them as part of the change. Edits left by an interrupted reviewer or landing are discarded.

> **Warning:** when a commit of the issue is, or may be, on the base branch, a retry deletes the uncommitted changes in the kept worktree. Copy them elsewhere first.

A comment that answers a hand-over made before the harness saw the QA tests fail, such as when they passed or timed out, runs the QA agent again with that answer. When that agent changes nothing and the saved tests are already committed, the harness runs them again. Taking the label off without a comment only runs the tests again.

To give an issue up, add `status:blocked` or close it.

> **Warning:** closing an issue deletes unpushed commits and uncommitted edits in the worker's worktree and branches.

Some failures leave a commit on the base branch whose checks nobody has seen pass, or a push whose result is unknown. The comment says so. Check the base branch. No run lands another change until you retry or close that issue, or a person with write access adds `status:blocked` to it.

## Clean up

`npx -y next-issue@latest clean` lists what closed issues left behind, such as worktrees, branches and labels, and asks before it deletes them. This can delete commits that never landed. It never deletes the default branch, even when it is named after a closed issue. It keeps a worktree with uncommitted changes, and a state file, worktree or branch that changed after it was listed. Before it deletes the leftovers of an issue, it reads the issue again. It keeps them all when the issue has reopened, cannot be read or has a run working on it.

`npx -y next-issue@latest uninstall` removes the repository setup once no run is going. It asks before it deletes the config, and keeps run history, worktrees and edited skills.

## Skills

`init` and `start` install three skills in the main worktree, for this project only:

- `create-issue` writes an issue that the harness can claim, then starts a run. Once you decide on a change, your agent files an issue and does not edit files, unless you ask it to implement the change in that session. When it fails part way, run it again with the same plan: it keeps the issues it created, even if you created issues from another plan in between.
- `answer-hand-over` helps you answer a hand-over.
- `set-up-repository` adds what next-issue needs and the repository lacks: a formatter, typechecker, linter, test runner, changed-tests command or CI that runs the full test suite. Use it when `init` leaves a command out, or to set up a repository for next-issue. It asks you to choose before it changes anything, keeps the tools that work, saves the commands, and asks before it commits or pushes. It makes its changes in your session, files no issue for the setup and starts no run.

Use them from the main worktree. A linked worktree may not load them; with Claude Code, use `claude --add-dir <main-worktree>`.

## Run files

Each run writes its log, summary and agent sessions to `.next-issue/runs/`. The harness deletes them after `keepRunDays` days. A saved pi session leaves out partial message and tool updates. The worker writes to `.next-issue/worker.log`.
