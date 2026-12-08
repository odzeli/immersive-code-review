---
name: immersive-code-review
description: Step-by-step PR review driven by the cluster-changes utility, one step per turn, each showing how the change fits the running system. Use when the user asks to walk them through a PR or a branch ("walk me through this PR", "step by step"), gives an Azure DevOps or GitHub PR link to review in steps, says "next step" / "go on", comments on the PR's files during such a review, or the Immersive Code Review extension sends "Review comments from the diff".
---

# Immersive code review

Decompose a PR into review steps with **cluster-changes** (deterministic def-use clustering), then reveal the steps **one per turn**. The user sets the pace: after each step, stop and wait for continuation. Answer in language user asks.

The utility ships with this skill in `tool/` under the skill's base directory: the binaries in `tool/cluster-changes/` (entry point `tool/cluster-changes/ClusterChanges.dll`), the TypeScript analyzer in `tool/ts-analyzer/`, its options and JSON format in `tool/README.md`, the algorithm in plain words in `tool/docs/how-it-works.md`.

The skill ships inside the Immersive Code Review extension for VS Code, which shows the review: the steps and changed files in its **PR Review** view, real diffs (merge-base on the left, the working file on the right), comments in the diff, PR threads synced with Azure DevOps and GitHub. The review lives in **review files** (section 3) that the extension watches. When the `review_*` tools are offered, use them: they write the same files and report warnings and errors. When they are not (the Agents window, a CLI), write the files yourself as section 3 describes; the extension picks them up.

## 1. Resolve the PR

Without a PR (the user names a source branch to review against a target branch), `base` is the target branch and `head` the source branch, both fetched from `origin`; skip the PR host lookup and pass no `prUrl` later.

Take `base` (target) and `head` (source) commits from the PR host:

| Host | Fetch | `base` | `head` | Clone `origin` ends in |
|---|---|---|---|---|
| Azure DevOps | Azure DevOps MCP `repo_pull_request`, action `get` (project, repo and id from the link) | `lastMergeTargetCommit` | `lastMergeSourceCommit` | `/_git/<repo>` |
| GitHub | `gh pr view <url> --json number,title,baseRefOid,headRefOid,headRefName` | `baseRefOid` | `headRefOid` | `github.com[:/]<owner>/<repo>(.git)` |

- Local clone: the path the user names wins. Otherwise find **every** working copy of the repo on the machine. There are often several: separate clones and git worktrees of a clone, each on its own branch.
  - Search the workspace roots (the parent folders of the current workspace and the usual clone roots such as `~/source/repos`, `~/src`, `~/git`, `~/repos`) for `.git` entries whose `origin` URL matches the table. A `.git` *file* (not folder) marks a worktree.
  - For each clone, also run `git worktree list --porcelain`. It lists every worktree with its path, HEAD and branch, including worktrees outside the search roots.
  - Pick in this order:
    1. a working copy (clone or worktree) with the PR's source branch already checked out;
    2. a clean working copy, where you fetch and check out the branch. A branch checked out in one worktree cannot be checked out in another, so prefer option 1.
  - Never switch branches in a working copy with uncommitted changes. If none exists, clone the repo.
  - List the working copies you found (path, branch, clean or dirty) and say which one you chose.
- Make sure local branch fully updated and synced with remote version of the branch: fetch, then fast-forward only.
- Check that `git rev-parse HEAD` in the clone equals `head`. Line numbers in links and in comments (section 7) are only valid while this holds.

## 2. Run the utility

```shell
dotnet "<skill base dir>/tool/cluster-changes/ClusterChanges.dll" --repo <clone> --base <base> --head <head> --exclude-tests --output <scratch dir>/pr<id>-steps.json
```

- `--output` goes to a scratch folder outside the clone (the session files folder when the host has one); `review_start` copies it into the review folder. Without the tools, write it straight to `<review folder>/cluster-changes.json` (section 3). Progress goes to stderr; discard it unless the run fails.
- `--exclude-tests` is the default; the user can turn it off.
- Requirements: the .NET 10 runtime or newer, git; Node.js 18+ for TypeScript files. `review_start` checks them and says what to install; without the tools, a failing `dotnet --list-runtimes` or `node --version` tells the same.
- Exit code `2` or an empty `steps`: rerun with stderr visible and read it.
- `tool/cluster-changes/ClusterChanges.dll` missing means a broken install: tell the user to reinstall the extension.

## 3. Plan the presented steps

- **Merge small steps.** Trivial and non-code steps touching 1–2 files go into one presented step with 2–3 *parts*. Example: a handler, the method it calls, and the related doc tweaks. M counts presented steps, not utility steps.
- Order by meaning: follow the PR title or the intent (main fix first). Inside a step, follow the utility's `layers` (definers before users).
- When a presented step merges unrelated utility steps, say so plainly ("this step merges a few unrelated small changes") and leave out the utility step numbers.

### Review files

Once the plan is ready, before presenting step 1, start the review.

- **With the tools:** call `review_start` with `repo` (the clone), `stepsFile` (the utility's JSON), `prUrl` (omit it when there is no PR yet) and `plan` (the presented steps in order, each `{ title, utilitySteps }`).
- **Without the tools:** write the review folder yourself. The extension opens a review written in the git dir of a workspace folder; otherwise ask the user to run **Immersive Review: Open Review Folder…**.
- **Warnings and errors.** Pass the warnings on to the user: the clone is not at the head commit, reviewed files have uncommitted changes, the PR moved since the run. When comments still wait for you, handle them first (section 7). Without the tools, check the same yourself: `git rev-parse HEAD`, and `git status --porcelain -- <files>`.
- **After the author pushes:** rerun the utility and start the review again. Local threads move to the new lines.

**The folder.** It is `<git dir>/immersive-review/<id>/`:

- `<git dir>` is `git rev-parse --absolute-git-dir` in the clone. It sits inside `.git`, so nothing reaches a commit.
- `<id>` is one of:
  - `ado-<project>-<repo>-<pr id>`;
  - `gh-<owner>-<repo>-<number>`;
  - `branch-<head branch>`.

  Every character other than a letter, digit, `.`, `-` or `_` becomes `_`.
- The extension watches the folder: a change shows in the view and the diff within a second.

**Schemas.** Each file has a JSON Schema in the extension's `schemas/` folder, `<skill base dir>/../../schemas/`. A file that breaks its schema, or carries a `version` other than 1, is rejected as a whole. The view and every tool result show the error, and the review refuses changes until the file is fixed.

| File | Content | Written by |
| --- | --- | --- |
| `cluster-changes.json` | The utility's output, unchanged | `review_start`, or you with `--output` |
| `review.json` | `version: 1`, `repo` (absolute clone path), `prUrl` (absent without a PR), `plan`, `currentStep` (the step being read; changing it opens that step's diff) | `review_start` and `review_showStep`, or you |
| `comments.json` | `version: 1`, `threads`: every thread in the diff | The extension (user comments, PR sync, publication results), the tools, or you |

```json
{ "version": 1, "repo": "C:/src/shop", "prUrl": "https://dev.azure.com/org/Shop/_git/shop/pullrequest/123",
  "plan": [ { "title": "Refunds in the order flow", "utilitySteps": [1, 4] }, { "title": "Small fixes", "utilitySteps": [2, 3] } ],
  "currentStep": 1 }
```

**Threads in `comments.json`.** A thread has these fields:

- `id`, `kind`, `path` (relative, `/`), `side` (`head` = the working file, `base` = the merge-base version), `startLine`, `endLine`, `resolved`, `messages`;
- optional: `step`, `publish`, and fields only the extension writes: `remote`, `publishRequested`, `linkedThreadId`, `draft`, `outdated`.

A message has `id`, `author` (`user`, `agent`, `prReviewer`), `body` (Markdown) and `createdAt` (ISO time), plus optional `pending`, `delivered` and `toPr`.

Kinds:
- `explanation`: your step comment.
- `discussion`: the user talks to you. It never leaves the machine.
- `prDraft`: meant for the PR.
- `pr`: a mirror of a PR thread.

Editing by hand:

- Read the file right before you change it and write the whole file back: the user and the extension change it too.
- New ids are `t<n>` for threads and `m<n>` for messages. Threads and messages share one counter; `n` must be larger than every number already used.
- Never edit a `pr` thread's messages or `remote`; they mirror the PR.
- To answer, append a message with `"author": "agent"`. On the user messages you read and answered, remove `pending` and `delivered`.
- To publish, set `"publish": { "status": "pending", "text": "<final text>" }` on the thread. The extension posts it and sets the status:
  - `published`, with `url`;
  - `draft`: no PR yet;
  - `failed`, with `error`.

  Read the result a few seconds later.

## 4. Present one step

Read the diff for the step's files (`git diff -U3 <base>...<head> -- <files>`) plus enough surrounding code to verify every claim (grep the head commit: who calls this, who sends a message, where a constant lives, how the host registers it, retry config). The step opens with two lines:

- **Workdir**: the clone's absolute path, branch and short head SHA, e.g. `C:\src\shop` · `feature/1234-order-refunds` @ `af109a6`.
- **Files**: one link per file of the step. A link to a changed file opens the review diff at that line.

First make the step current: `review_showStep` with the step number, or set `currentStep` in `review.json`. The extension opens the step's diff and folds the comments of other steps.

### What a step and a comment explain

Both the step and each line comment answer four questions, about the change and about the place it lands in. Write the labels as bold headings in the user's language and drop a block that has nothing to say.

- **Why**: the problem the change solves or the capability it brings, in 1–2 sentences.
- **Where it fits**: what this place is in the system (who calls it, when, in which flow, what it hands its result to) and what the change does there.
- **System impact**: what changes in the running system, seen through the lens (section 5). One bullet per lens that matters here, tagged with the lens name in italics and stating a concrete fact about this code: `- *Lifetime*: ...`.
- **Review**: ⚠️ risks and ❓ questions for the author.

Put identifiers, paths and values in backticks. Use a small table when listing places or cases (line → what), and a short timeline or worked example when a mechanism is easier shown than told.

### Line comments

Before sending the step, annotate its new code. The user reads these comments in the diff as the main explanation. Write each with `review_addComment` (`file` relative to the clone, `startLine`/`endLine` in the head version, `step` = N, `text`), or without the tools as an `explanation` thread in `comments.json` (section 3). Do not resolve the previous step's comments; the extension folds them.

- **One comment per logical change**, not per hunk. Hunks that repeat one pattern (the same field copied in five selects) share a single comment on the first of them, which names the other lines. A hunk carrying its own decision gets its own comment.
- Skip hunks with `newRange.count` 0 (deletion only) and `triviaOnly` hunks; the user wants only what was added or changed.
- Lines: `newRange.start` to `start + count - 1`, in the head version.
- Text: the four blocks above, narrowed to these lines; the comment renders as Markdown:
  ```markdown
  ### Step N · <change in a few words, `code` in backticks>

  **Why**
  1–2 sentences.

  **Where it fits**
  1–2 sentences on this place in the flow and what the change does in it.

  **System impact**
  - *<lens>*: concrete effect on this code

  **Review**
  - ⚠️ risk; nest sub-cases as indented bullets
  - ❓ question to the author
  ```

### The step in chat

The step text is the overview, built from the same four blocks:

- **Why**: the problem of the whole step, in 1–3 sentences.
- **Where it fits**: per part, the file, its place in the flow and what changed, with links.
- **System impact**: the step-level picture across its files: how the parts together change the running system.
- **Review**: each risk in one line, linked to the line whose comment details it.

Every mention of code is a clickable link at the place it is described:

- A file: `[Name.cs](C:/abs/path/Name.cs)`.
- A member or changed hunk: link the symbol name to its line in the head version, `[Cancel](C:/abs/path/OrderService.cs:169)`. Take the line from the hunk's `newRange.start` or by grepping the head commit; one link per member, at its first mention in the step.
- Use absolute paths into the clone the user named, with `/` separators; wrap paths containing spaces in `<>`.

End with "Tell me when you're ready for step N+1" and the name of the next step.

The user sees only the final message of a turn. Put the **full** step text there (in the `task_complete` summary when that tool exists), never "see above".

## 5. The system lens

The lens is how you look at every change, in steps, comments and answers. Look through each layer, trace it in the code at the head commit, and write only the layers where this change creates, alters or relies on something. A layer earns a bullet when knowing it would change what the reviewer checks or decides at this place; a layer that would only restate the obvious stays silent.

| Lens | What to trace |
|---|---|
| *Business flow* | Which business process the code serves and how the change alters it end to end (an order is cancelled → stock is released → the refund is issued). |
| *Delivery* | Which host, image and service (container, Swarm or Kubernetes service, app service) ship it; config and secrets per environment; whether a bad value stops start-up or degrades silently; old and new versions side by side during a rolling deploy; migrations and rollback. |
| *Topology* | Replica count, concurrency, races, message ordering, redelivery and retries, timers. |
| *Component lifecycle* | Host start-up order, hosted services, DI lifetimes (singleton, scoped, transient), what a restart or deploy resets. |
| *Lifetime* | Where state lives (per call, per request, per agent run, per process, persisted), how long, how large it grows, and what releases it. |
| *Entity and contract* | An entity's states and transitions, versions, deletion and retention; wire and storage formats and their compatibility with data already stored or in flight (index, queue, chat history). |

A layer you cannot trace in the code becomes a ❓ for the author. Cite where a value is defined (file and line) and whether it is config or a constant.

## 6. Follow-up questions

The user drills into terms and mechanisms between steps ("what is an outbox", "why 2 days", "who sends this", "where is this set"). Answer from the code at the head commit, through the lens (section 5):

- Explain mechanisms with a concrete timeline or a worked example; tables work well for that.
- When a follow-up shows that an earlier claim was overstated or missed something, say so plainly and give the corrected picture.
- Stay in explain mode: change code only on an explicit request.
- After the answer, repeat the offer of the next step.

## 7. Comments on code

During a review this section takes precedence: a comment is a question, a remark or a PR comment, and code stays unchanged unless the user explicitly asks for an edit.

Polishing a PR comment, everywhere: in English unless the user asks otherwise. The user's words are the substance: polish them into problem → impact → suggestion and add no claims of your own.

Every comment the user writes in the diff goes through you. It reaches you in one of two ways:

- **Chat message from the extension.** In the VS Code chat, the extension sends "Review comments from the diff …" with the thread ids, kinds and quoted text.
- **The file.** Elsewhere, or when that message did not arrive, the user asks you to check the comments or pastes the copied list. The comments wait in `comments.json` as user messages with `pending: true`.

Read them with `review_listComments` (`pendingOnly: true`, or the listed `threadIds`), or read `comments.json`. Act by kind:

| Thread | What the user wants | What you do |
| --- | --- | --- |
| `discussion` (no prefix) | A question or a remark to you. Always local | Answer as in section 6, anchored to the thread's lines, **both** in chat and in the thread (`review_reply`, or an agent message in the file). The thread version may be shorter. Resolve after answering a plain question; leave a remark open. Never publish a discussion on your own |
| `discussion` with `publishRequested` | The user pressed **Publish to PR** | Write the PR comment from the user's messages in the thread. Take your own points only where the user agreed with them in the thread. Publish it on the discussion's id; the extension creates a linked PR thread |
| `prDraft`, or a message with `toPr` (`forPullRequest` in `review_listComments`) | The user started with `PR:`: a comment for the PR | Polish and publish |
| `pr` with a pending user message | A reply in a PR thread | Polish it as a reply in that conversation and publish |

**Publishing goes through the extension only**: `review_publishToPr`, or a `publish` request in `comments.json` (section 3). Never post with Azure DevOps MCP or `gh`: the thread in the diff would not learn about the comment.

- **The extension's checks.** Before posting, the extension compares the PR's current head with the reviewed head. If the author pushed since, nothing is posted and the result says so. Tell the user, update the clone, rerun the utility, start the review again, then publish.
- **After publishing**, show the published text and its link in chat.
- **Without a PR**, the text is kept as a draft; tell the user. When the review later gets the PR URL, list the `prDraft` threads that carry a `draft` and offer to publish them in one go.
- **A PR comment the user writes in chat** about a linked line: publish it with `review_publishToPr` passing `file`, `startLine` and `endLine` (no thread id). Without the tools, add a `prDraft` thread with a `publish` request.
- **Resolving.** The user resolves PR threads with the button in the thread, which changes the PR too. You only resolve local threads.
- **The PR's own conversation.** Threads authored `prReviewer` come from the PR. Read them as context; answer them only when the user asks.

## 8. Finish

After the last step, give a 1–3 line verdict per step: the main fix, review notes, non-blocking suggestions. On request, turn review notes into English PR comments (a short heading, the problem, its impact, and a concrete suggestion) and publish them through the extension (section 7).
