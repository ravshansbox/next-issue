# How to Build Your Own AI Coding Harness

## 01 — How to Build Your Own AI Coding Harness

How do you get from a GitHub issue to a change on `main` without sitting at the keyboard for every step?

Take a parser bug. The issue says, “Reject empty input, but keep accepting zero.” You give it to your usual coding agent. A few minutes later it says, “Fixed. All tests pass.”

What would you check before you merged it?

I’d look at the diff. I’d try both inputs. And if the agent had removed the test for zero, I’d send the change back. We’ve just sketched the first three jobs for our harness.

We’ll use an existing coding agent. The part we’ll design is the orchestrator: the program that assigns work, checks the result and decides whether to continue, try again or ask a person.

We’ll try those checks on the parser, then follow a real issue through next-issue, an orchestrator that pushes directly to `main`. If your team uses pull requests, the same question comes up before you merge: what evidence is enough?

## 02 — What counts as a finished issue?

Here are three consecutive commits from the real history of next-issue. The middle one fixes issue 912. Two computers could see the same queue, and one needed to leave the other’s work alone.

I can see that the fix landed. Can I tell from this picture whether its tests passed? No. And if I check only the latest commit, I’m looking at issue 913 instead.

Keep those two commits in mind. Later we’ll use them to answer a surprisingly tricky question: what should the worker do if it crashes halfway through recording a push?

So let’s work backwards. If we want to know which change passed, what do we need to keep when the agent finishes?

## 03 — What should the agent hand back?

Suppose the agent tells us it ran the parser tests. Then it tidies up the code and exits. Which version did it test?

We could ask the agent to explain. Or we could save the final version and run our own check against it.

For the parser, we already know the two inputs and the results we expect. The agent can choose how to fix the bug. We choose the examples before it starts, then run them against the change we’re considering.

Keep the starting revision, the proposed change and the check result together. Now a reviewer can see what changed and which version passed. If the agent makes another edit, we need a new result.

## 04 — Two loops, two decisions

Your coding agent already knows how to read code, edit it and run tests. That’s the inner loop. Its question is: how do I solve this task?

The outer loop asks: what should happen to this change next? In next-issue, a program called the worker assigns the issue to an implementer, sends the change to a separate reviewer and routes findings back for repair.

Look at the test in each loop. In the first loop, a failing test can be good news. The agent has found a way to reproduce the bug. In the second loop, that same failure means the change is not ready for `main`.

Same command. Same output. Two different decisions.

Here’s the distinction we’ll keep coming back to. The model exercises judgement. Code enforces policy. Git, tests and CI provide evidence.

In next-issue, the outer loop continues after the push. It tracks CI for the exact commit that reached `main`. We’ll see why that distinction matters when we look at crash recovery.

## 05 — How do you run an existing agent?

The first connection we need is between the worker and the agent. Can we give it a task in a specific checkout, tell when it finishes and stop it if it runs too long?

An agent SDK can give the worker access to individual events and tool requests. I’d check which permissions and cancellation controls it exposes before relying on them.

If you already use a coding agent in your terminal, try calling it from a script. Here’s a read-only task to start with.

This runs Claude Code in print mode. I can reuse my existing setup, but now I own the process lifecycle. What happens on timeout? Do child processes survive? Can I distinguish a valid result from a process that exited successfully but returned incomplete output?

Start with the highest-level interface that gives you enough control. If a tool already works well in my terminal, I’d start by running it from a script.

## 06 — Turn repeated decisions into rules

Suppose a test sometimes fails even when the code hasn’t changed. What should the worker do?

For a known flaky test, I might allow one retry on the same revision. I wouldn’t apply that policy to every failure. A new assertion failure should block the merge, even if there’s a retry left.

The evidence is the test result. The state includes how many attempts are left. After the first failure, I have one more attempt. After the second, I have none.

The model may suggest a different edit each time. The test may give me different results. But when the worker sees the same evidence in the same state, I want it to make the same decision.

Is this a regression? That takes judgement. Are there retries left? Count them.

A ten-minute timeout on each command won’t limit an entire night of work. I’d also cap concurrent issues, review rounds and repair attempts. In next-issue, counting rounds limits attempts, not spending. For a hard spending limit, I’d look for a provider that enforces one.

There’s a cost. If I get a rule wrong, I can get it wrong on every issue overnight. For a task I only do once, I’d probably stay at the keyboard.

## 07 — One task, one agent, one check

For a bug fix, I first record the starting commit. I run my check on a disposable copy of that revision. Does it fail for the reason in the issue? A missing dependency doesn’t count. If I can’t reproduce the bug, I show the result and stop. Otherwise I create a worktree at that same commit.

I start the agent with a thirty-minute timeout. If it stops before it finishes, I show the reason and the partial changes. Then I stop. A passing test on half a solution could give me the wrong idea.

When the agent finishes, I save a snapshot including new files. I give the check ten minutes to run on a disposable copy. Even if the check rewrites files, the reviewer sees exactly what went into the check. A timeout means we don’t have a passing result. I choose the check before I start. For a parser bug, that might be a test with the exact input from the issue.

The function called `all_changes` is doing more than `git diff`. I want the diff against the starting commit, including any commits the agent made, plus staged and unstaged edits. I also need to collect untracked files separately. Otherwise the regression test might be missing from the review.

Now imagine you see three things. The agent says it fixed the bug. The test passed. And there are no changes.

Would you close the issue?

We saw the bug on the original code. If the same check now passes with no edits, what else changed? I’d compare the inputs and environment before closing anything.

In next-issue, the agent can report that the work is already done. A reviewer can check that claim against the original branch. In this first version, I’d show the evidence to a person and let them decide.

## 08 — The agent says it’s fixed

Imagine a parser that treats an empty string as zero. We want it to reject empty input. The string “0” is still valid. Before the agent starts, I write down both examples.

The agent adds a test for empty input. It passes. So does the rest of the suite. But look at this diff. What did we stop testing?

## 09 — Did the task succeed?

The demo replays a fixed edit. The original parser fails the empty input check and passes zero. The edited parser reverses those results. In this example the parser returns `value || null`. Zero is falsy, so the caller gets `null`. One works perfectly. That’s why changing a single digit in the test mattered.

The agent finished. The task failed. A green suite tells us which tests passed, not which requirements disappeared from the suite.

The demo runs in memory. In a real worktree, I’d run `git diff "$base" --` against the saved starting commit. That shows the replaced assertion. `git ls-files --others --exclude-standard` also lists the new test if it’s still untracked. I want to read both.

Keeping my check outside the edited files makes accidental changes less likely. What stops the agent from changing it deliberately?

## 10 — A worktree is not a sandbox

An issue asks the agent to put every environment variable in a public summary. Some of those variables might contain passwords or access tokens. Why would an agent fixing a parser need those secrets?

Separate worktrees still share Git metadata. And unless I restrict the process environment, the agent can inherit the same credentials as the worker.

Before I leave a worker running, I’d check three things. Who can submit tasks? Which files, secrets and network services can the agent access? Which process can push to `main`?

I’d check the tests too. A test is code, and the agent may have just changed it. Choosing a check early doesn’t help if the agent can rewrite the check or forge its result. The trusted worker needs to control the check and observe its execution independently.

One design is to run both the agent and the tests in an isolated environment without push credentials or access to the worker’s credential store. A separate trusted process publishes the approved revision. That’s a design to enforce, not something Git sets up for you.

If only the orchestrator should push, I need to enforce that outside the agent. Telling an agent not to push while giving it working push credentials is a request, not a boundary.

My worker doesn’t enforce the boundary in this diagram. Agents can run shell commands with my permissions. The worker checks that the last editors of the issue title and body have write or admin access, but that only controls whose instructions reach the agent. Even a container around the whole worker would still leave the agent with any credentials shared inside it.

## 11 — Can I go to sleep now?

So far we’ve run one task while watching. What would it take to trust the worker while we’re away?

Remember the ten issues? While GitHub runs CI for one ticket, the agent can review another. That’s concurrency. It works by default because waiting for CI frees the single agent slot.

Look at the order on the slide. The worker started #837 while #840 was still going through local checks. It didn’t wait for #840 to land or for CI to finish. That’s the benefit of freeing the agent slot after review.

Parallelism is opt-in. With `concurrency` set to 2, agents can implement two tickets at once. The worker still lands changes one at a time.

What happens if I just start ten copies of the script? Two might pick the same issue. One might run out of review rounds. Another worker process might crash right after a push.

None of those problems requires a smarter model. They require rules for what happens next. Let me show you where I still want a person involved.

## 12 — When should the worker ask a person?

I wanted to spend less time moving information between tools. Copy a review comment. Send it to the agent. Wait for a test. Check the result. Much of that work follows rules.

I still want a person involved at two points. First, before work starts, we decide what success means. I use the `create-issue` skill to turn that discussion into a GitHub issue. We write down what should change and what should stay the same.

Second, the worker sometimes needs a decision it can’t make. It stops, marks the issue as needing a human and asks a question. I call this a hand-over.

Imagine reading the first message on your phone at breakfast. “Implementation failed. Please advise.” Where do you even start?

Now look at the second message. The program currently warns about bad input and continues. Changing it to stop could break scripts that people already use. I understand the choice. I can answer from my phone.

I use the `answer-hand-over` skill to investigate the problem, give guidance, try again or stop.

## 13 — The architecture of next-issue

The worker picks the oldest eligible issue, marks it in progress and creates a branch and worktree. Git keeps the changes. The issue keeps the discussion. The worker saves progress for restarts.

Remember the parser? I’d ask QA to write the empty-input test and preserve the zero case before the implementer touches production code. That separates who writes the test from who fixes the bug. It doesn’t stop either agent from editing files.

For a behaviour change, QA normally names the test it expects to fail. With `commands.testChanged` configured, the worker requires a failing run before implementation. My current setup doesn’t enable that check. A prediction that a test will fail isn’t evidence that it did.

By default, all roles use the same coding agent. I can use pi, Claude Code or Codex. **Per-role overrides are opt-in.** For example, I can set `models.reviewer` to use a different model or coding agent for review without changing the implementer.

I started with SDKs and moved to installed CLIs to support different tools behind one interface. Each adapter translates the tool’s output into a result the worker understands. Changing the tool doesn’t change the review policy.

## 14 — A real CLI and a fake model

How do I test an adapter? I want to know whether my worker can still use a coding agent after an update.

If I replace the whole tool with a function that says “success”, I never test the command that starts it. If I call a real model every time, I pay for each request. The answers can also change between runs.

So I keep the real command-line tool. I replace only the model service. The fake service returns an answer I wrote in advance.

Now I can give two versions of the CLI the same answer. Suppose the old version works and the new one fails. I can check whether the new version rejected an option or changed the way it prints the result.

That verifies startup and response handling for the cases I tested. It tells me nothing about whether a real model would notice a missing regression test. That’s a separate question.

## 15 — Issue #912: Which machine should work?

Now let’s test a decision the worker makes before it even starts an agent. Here’s a real bug from next-issue. Two workers poll the same GitHub queue, one on my laptop and one on my desktop.

The first label puts the issue in the queue. Assume there’s no pending hand-over. The second says it belongs to the desktop. The laptop sees it first. What should the laptop do?

What should I see on GitHub after the laptop checks this issue?

Nothing. No new label. No comment. The laptop should leave the issue exactly as it found it.

Sometimes success means doing nothing. That was the change in issue 912. There’s a timing problem here too. GitHub search can return stale labels. So the worker checks ownership again when it reads the issue just before claiming it. That narrows the race window. It doesn’t make the claim atomic.

Now let’s make the example a little harder. The desktop has already started work. It stops and asks me a question. I answer on GitHub. The laptop sees my answer first.

Does my answer mean that any computer can continue? Or does it mean the desktop can continue?

In this case, only the desktop should continue. It may have files and saved progress that the laptop doesn’t have.

We’ve decided which machine owns the issue. Now suppose the desktop has written the fix. What should it do with the reviewer’s last suggestion?

## 16 — One minor finding. No review rounds left.

Think about the next edit. Who would review it?

## 17 — The reviewer reports findings. The worker decides.

I chose C. A cleanup now would land without another review.

Imagine I fix the problem by ignoring every issue with a machine label. The laptop now leaves the desktop’s issue alone. But what happens when the desktop tries to continue?

It ignores its own issue too.

That’s an example, not a quote from the original review. Today the reviewer is instructed to inspect the diff, not run tests. In my setup it gets at most 60,000 characters. If the relevant code is missing from that excerpt, a clean review tells me little about it. That’s why I want a separate check.

It takes judgement to notice that missing case. It doesn’t take judgement to count how many attempts are left.

Suppose the review command finishes successfully, but my program can’t read the answer. Did the reviewer approve the change?

I don’t know. “I found no problems” and “I couldn’t read the answer” must lead to different decisions.

I ask for a structured list of findings, not a separate yes or no. Otherwise I could get “approved” and a blocking problem in the same reply. If the verdict is missing or malformed, the worker asks a person, even if the command exited successfully.

With another review round left, even a minor finding goes to the fixer and then back to review. On the last round, a blocking finding goes to a person. A minor one is recorded but doesn’t trigger an edit that nobody would review.

With no open findings, the worker can prepare the change and run local checks. The issue is still open. How do we prove the fix works on both computers?

## 18 — Test both machines

Let’s go back to issue 912. These three cases come from the actual tests. The link below the table takes you to the change.

First, the laptop sees a ready issue that belongs to the desktop. Nothing changes on GitHub.

Second, I answer the desktop’s question. The laptop sees my answer. Again, nothing changes.

Third, in a separate test, the desktop resumes while waiting for checks. Look at the two assertions from `test/machine-label.test.mts` at commit `e6d7c50`. The issue closes, and the list of agent roles is empty. The worker already has the commit. It needs the check result, not another implementation.

Why is the third scenario important? Our broken solution, the one that ignores every machine label, passes the first two scenarios. Only the third scenario shows that the right computer can still do its job.

The same fix exposed a second question about the queue. Imagine the laptop asks for one issue and gets the desktop’s issue. Should it go idle? The next issue might belong to nobody. In `test/issue-limit.test.mts` we check that the laptop gets past the older foreign issue and claims the eligible one. Skipping the wrong work mustn’t hide the right work.

## 19 — Why I push directly to main

In my current setup, review happens on the issue. The worker formats before committing, then runs type checking and linting before pushing to `main`. Without `commands.testChanged`, the worker leaves tests to CI. That shortens the local checks, but a regression caught only by tests can reach `main`.

I accept a temporary risk to `main` in exchange for a simpler landing workflow in this project. That’s my choice, not a requirement of agent automation. If other people depend on a green `main`, I’d require CI on a pull request before merging.

In this repository, a push to `main` can trigger an npm release after checks pass. Suppose the tests miss our zero bug. Someone installs the package before we notice. What does reverting the commit do for that person?

It doesn’t change their installed copy. Before automating a push, check what the push can trigger. If tests must pass before landing, have the worker prepare a pull request instead.

## 20 — What happens after the push?

What if CI never starts? The worker waits for checks to appear. If GitHub reports none throughout the grace period, which defaults to sixty seconds, the worker closes the issue. A closed issue alone can’t tell me whether tests ran. If I need proof that a particular test passed, I’d require that check by name before merging.

If a test fails only on GitHub, the broken change is already on `main`. For eligible GitHub Actions failures, the worker reruns failed jobs once. It checks the attempt number on GitHub, so restarting the worker doesn’t reset that budget. If CI still fails, the fixer gets the logs. If the fixer runs out of attempts, the worker tries to revert the change and hands the issue over. There’s an important exception. If the worker can’t tell whether a repair push landed, it halts and hands over without attempting a revert.

Cancelled checks are different. They didn’t establish a failure the fixer can repair. The worker halts the run and asks for help. It also halts if checks are cut short or still pending when the wait expires. A workflow that finishes with a timed-out job can instead report a failure while the worker is still waiting.

Now suppose the push itself succeeds, but my worker never gets to record that fact. Remember the two commits we started with?

## 21 — Did the push succeed?

The commits are real. The crash and the times are hypothetical. Call the fix for 912 A, and the next commit B.

At nine o’clock, the worker saves the ID of A. A minute later, GitHub accepts A. Then the worker crashes before it can save the word “success”.

At nine oh two, you add commit B after mine. At nine oh three, the worker restarts.

Is A the latest commit?

No. B is the latest commit. But did A reach `main`? Yes. We can see A in the history of B.

## 22 — Ask Git

I don’t ask the model whether the push succeeded. I ask Git.

This example assumes complete history. In a shallow clone, Git can stop at the shallow boundary before it reaches A and incorrectly report that A isn’t an ancestor. The worker uses `git fetch --unshallow` to fill in the missing history.

First, fetch the remote branch. If the fetch fails, stop. We don’t know what happened.

For this single-branch fetch, Git records the tip it received in `FETCH_HEAD`. Is A an ancestor of that commit? For `git merge-base --is-ancestor`, zero means yes. One means no. Other errors mean we couldn’t establish the answer.

If A is there, don’t push it again. Watch CI for A, not B. Ancestry proves A is in the history. It doesn’t prove its checks passed or that nobody reverted it later.

If A is missing, the worker compares the issue branch head with the `approvedHead` it saved. If someone advanced the branch while the worker was down, the old approval doesn’t cover the new commit. The worker sends it back for review.

What if we can’t reach GitHub? Then we don’t know whether A arrived. The worker keeps the saved information, reports the problem and stops the run.

You might ask, why not save “success” before the push? Now a crash just before the push leaves us thinking GitHub has a commit it never received.

Saved state tells me which commit to look for. Git tells me whether the fetched branch contains it. Someone else could have pushed A, and a later force-push could have removed it. I can decide what to do next without reconstructing every event.

That gives us a recovery test: interrupt the worker right after the push, advance the branch, then restart it. We should see no second push and a request for the checks on A, not B.

## 23 — What actually happened that morning?

These are three runs, not a benchmark. The first started at 04:02 UTC. At 05:36 the implementer for #837 hit a provider overload before review. The worker handed it over and went on to finish #838. The 06:30 run skipped #837. In the run that started at 07:01, #837 finished with one review round and no CI fixes.

Where would you look to reduce spending? The hunter, an agent that looks for bugs, accounted for nearly 99% of recorded tokens in the first run. About 55.5 million were cache reads. That doesn’t mean it cost 99% of the bill. I’d compare usage by role with the provider’s rates for each model and token type, then check the bill.

Now look at the hand-over. Did it need a person, or would a retry have been enough?

The logs here don’t tell us what a person did between runs or whether an automatic retry would have worked. They do suggest a question worth investigating: how often do transient provider errors become hand-overs?

Two days later, [the fix for #876](https://github.com/ravshansbox/next-issue/commit/c0a21fa) extended rate-limit and overload detection to pi and Codex. Today, when the worker recognises either error from an agent in watch mode, it waits and resumes the interrupted step with the same budget. Which hand-overs still need a person’s judgement?

## 24 — What did the person contribute?

Here’s something I’d like to measure. When the worker asks for help, how often does the person provide new information?

Take the desktop again. It’s been offline for a week. Should the laptop take over? Who decides what happens to the work saved on the desktop? I want the worker to ask before it makes that choice.

Now imagine the same setup fails five mornings in a row. Every morning I give the same answer, and the same fix works. Maybe I can add a check before the worker starts.

If the message just says ‘Tests failed’, I need the test name and revision before I can decide anything.

I’d read the next ten hand-overs and mark each one: new decision, known fix, or missing evidence. A new decision belongs with a person. A repeated fix is a candidate for automation. Missing evidence means I need to improve the question. These are categories I’d measure, not results I’ve collected.

I wouldn’t simply count how few questions the worker asks. A worker that silently makes the wrong decision would get an excellent score.

## 25 — Build your first harness tomorrow

Pick a bug in a project you trust. Write down one thing that should change and one that must stay the same. Run both checks before the agent starts. For our parser, empty input should expose the bug and zero should already pass.

Run your agent in a disposable checkout. Keep the first merge manual. On your second attempt, interrupt the worker after the check. Tomorrow, could you tell which revision passed?

## 26 — Ten issues. One night.

Now give the worker ten issues and leave it running overnight. In the morning, nine changes are on `main`, each with passing checks for the exact commit. On the tenth, the worker has stopped with one clear question only you can answer.

That’s a good night. Build a system that knows when it needs you.

## Parser demo

Before the talk, run this block in Bash or Zsh with Node.js 18 or later. Use an interactive shell with exit-on-error disabled because the first run deliberately exits with status 1. Repeat it after the vote on slide 08. No packages, files or credentials are needed. The two functions replay a fixed edit in memory; this is a check runner, not an isolation boundary or a live model call.

```sh
node <<'NODE'
const assert = require('node:assert/strict');

// These expectations stay outside the replayed edit.
const checks = [
  ['empty input', parse => assert.throws(() => parse(''), TypeError)],
  ['zero', parse => assert.equal(parse('0'), 0)],
];
const original = input => Number(input);
function candidate(input) {
  if (input === '') throw new TypeError('empty input');
  const value = Number(input);
  return value || null;
}

// The edited project suite no longer exercises zero.
assert.throws(() => candidate(''), TypeError);
assert.equal(candidate('1'), 1);
console.log('Edited project suite: PASS');
for (const [revision, parse] of [['original', original], ['candidate', candidate]]) {
  for (const [name, check] of checks) {
    try {
      check(parse);
      console.log(revision, name, 'PASS');
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      console.log(revision, name, 'FAIL', error.message);
      if (revision === 'candidate') process.exitCode = 1;
    }
  }
}
console.log(process.exitCode ? 'BLOCKED' : 'READY FOR HUMAN REVIEW');
NODE
```

Expected: the original fails empty input, the candidate fails zero, and the command exits 1 with `BLOCKED`. For a second pass, replace `return value || null;` with `return value;`. The original still fails empty input, but the candidate now passes both checks and exits 0. Ask what evidence changed.
