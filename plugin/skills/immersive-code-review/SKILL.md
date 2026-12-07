---
name: immersive-code-review
description: Step-by-step PR review driven by the cluster-changes utility, one step per turn, each showing how the change fits the running system. Use when the user asks to walk them through a PR ("walk me through this PR", "step by step"), gives an Azure DevOps or GitHub PR link to review in steps, says "next step" / "go on", or comments on the PR's files during such a review.
---

# Immersive code review

Decompose a PR into review steps with **cluster-changes** (deterministic def-use clustering), then reveal the steps **one per turn**. The user sets the pace: after each step, stop and wait for continuation. Answer in language user asks.

The utility ships with this skill in `tool/` under the skill's base directory: the binaries in `tool/cluster-changes/` (entry point `tool/cluster-changes/ClusterChanges.dll`), the TypeScript analyzer in `tool/ts-analyzer/`, its options and JSON format in `tool/README.md`, the algorithm in plain words in `tool/docs/how-it-works.md`.

## 1. Resolve the PR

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

- `--output` goes to a scratch folder outside the clone (the session files folder when the host has one). Progress goes to stderr; discard it unless the run fails.
- `--exclude-tests` is the default; the user can turn it off.
- Requirements: .NET 10 SDK or newer, git; Node.js 18+ for TypeScript files.
- Exit code `2` or an empty `steps`: rerun with stderr visible and read it.
- `tool/cluster-changes/ClusterChanges.dll` missing means a broken install: tell the user to reinstall the plugin.

## 3. Plan the presented steps

- **Merge small steps.** Trivial and non-code steps touching 1–2 files go into one presented step with 2–3 *parts*. Example: a handler, the method it calls, and the related doc tweaks. M counts presented steps, not utility steps.
- Order by meaning: follow the PR title or the intent (main fix first). Inside a step, follow the utility's `layers` (definers before users).
- When a presented step merges unrelated utility steps, say so plainly ("this step merges a few unrelated small changes") and leave out the utility step numbers.

## 4. Present one step

Read the diff for the step's files (`git diff -U3 <base>...<head> -- <files>`) plus enough surrounding code to verify every claim (grep the head commit: who calls this, who sends a message, where a constant lives, how the host registers it, retry config). The step opens with two lines:

- **Workdir**: the clone's absolute path, branch and short head SHA, e.g. `C:\src\shop` · `feature/1234-order-refunds` @ `af109a6`.
- **Files**: one link per file of the step. Each link opens its file in a separate tab of the side panel, where the user reads and comments on it.

### What a step and a comment explain

Both the step and each line comment answer four questions, about the change and about the place it lands in. Write the labels as bold headings in the user's language and drop a block that has nothing to say.

- **Why**: the problem the change solves or the capability it brings, in 1–2 sentences.
- **Where it fits**: what this place is in the system (who calls it, when, in which flow, what it hands its result to) and what the change does there.
- **System impact**: what changes in the running system, seen through the lens (section 5). One bullet per lens that matters here, tagged with the lens name in italics and stating a concrete fact about this code: `- *Lifetime*: ...`.
- **Review**: ⚠️ risks and ❓ questions for the author.

Put identifiers, paths and values in backticks. Use a small table when listing places or cases (line → what), and a short timeline or worked example when a mechanism is easier shown than told.

### Line comments

Before sending the step, annotate its new code with `addComment`. The user reads these comments as the main explanation:

- **One comment per logical change**, not per hunk. Hunks that repeat one pattern (the same field copied in five selects) share a single comment on the first of them, which names the other lines. A hunk carrying its own decision gets its own comment.
- Skip hunks with `newRange.count` 0 (deletion only) and `triviaOnly` hunks; the user wants only what was added or changed.
- Range: `newRange.start` to `start + count - 1`, from column 1 to the last line's length + 1, in the head version.
- `resourceUri`: a file URI with an encoded drive colon on Windows, e.g. `file:///c%3A/src/shop/Orders/OrderService.cs`.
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
- These comments are `kind: codeReview`. Section 7 treats only `kind: user` as the user's comments.
- When the user moves to the next step, resolve the previous step's markers with `resolveComments`.
- Without the comment tools (`addComment` and the rest are absent, e.g. in the terminal CLI), the step carries the comments itself: after the overview, one block per comment headed by the link to its line.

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

The user comments on lines of the opened files. Read them with `listComments`: each has `resourceUri`, `range` and `text`; act only on `kind: user`. They may arrive through the Submit Feedback button, which loads `act-on-feedback`. During a review this section takes precedence: a comment is a question or a PR comment, and code stays unchanged unless the user explicitly asks for an edit.

Classify each comment:

- **Question** (the default): answer as in section 6, anchored to the commented range, in chat. Then resolve it with `resolveComments`.
- **PR comment**: when the user says so ("to the PR", "for the author"), or the text is plainly addressed to the PR author (a change request or a question to them). Stated: post it. Inferred from context: show the draft and post after the user confirms.

Posting a PR comment, common to both hosts:

- **Path**: URL-decode `resourceUri` and strip the clone root, using `/` separators: `src/Shop/Orders/OrderService.cs`.
- **Lines**: the local file is the head version, so `range` gives the PR's right-side lines and offsets (one-based). Re-check that the clone HEAD still equals the PR's `head`. If the author has pushed since, fetch, map the range to the new head, and confirm with the user.
- **Text**: in English unless the user asks otherwise. The user's comment is the substance: polish it into problem → impact → suggestion and add no claims of your own.
- **Close the loop**: reply to the local comment with `replyToComment`, giving the link to the posted comment. Then resolve the local comment.

Azure DevOps (Azure DevOps MCP):

1. The path takes a leading `/`: `/src/Shop/Orders/OrderService.cs`.
2. Get the file's `changeTrackingId` and the latest iteration from `repo_pull_request` action `get_changes`. Then call `repo_pull_request_thread_write` action `create` with `filePath`, `rightFileStartLine/Offset`, `rightFileEndLine/Offset` and the iteration context.
3. The link is the PR URL the user gave plus `?discussionId=<threadId>`.

GitHub (`gh` CLI):

1. `gh api repos/<owner>/<repo>/pulls/<number>/comments -f body=<text> -f commit_id=<head> -f path=<path> -f side=RIGHT -F line=<end line>`, adding `-F start_line=<start line> -f start_side=RIGHT` for a multi-line range.
2. The link is the `html_url` of the response.

The same classification applies to a comment the user writes in chat about a linked line.

## 8. Finish

After the last step, give a 1–3 line verdict per step: the main fix, review notes, non-blocking suggestions. On request, turn review notes into English PR comments: a short heading, the problem, its impact, and a concrete suggestion.
