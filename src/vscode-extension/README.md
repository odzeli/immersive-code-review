# Immersive Code Review

Review a branch or a pull request in real diffs, step by step, together with the Copilot agent.

The extension brings the `immersive-code-review` skill to the chat. The skill splits the change into review steps with
the deterministic `cluster-changes` utility (shipped inside the extension) and explains each step. The extension is
where you read the result:

- **Immersive Code Review** in the Source Control side bar: the review steps with their files, and **All changes** with every
  changed file. A file touched by several steps appears under each of them. A click opens the diff of the whole file:
  the merge-base version on the left, the working file on the right.
- **Links in chat open the diff.** When the agent links `OrderService.cs:169`, the file opens as the review diff at
  that line, and **Immersive Code Review** selects the file under its step. The first link of a review also opens
  **Immersive Code Review** in the side bar, so the step list sits next to the diff. **Open File Without Diff** opens the plain file.
- **Comments live in the diff.** The agent's explanations of the current step are expanded; other steps are folded.
- **Every comment you write goes to the agent.** A comment without a prefix is a local discussion: the agent answers
  in chat and in the thread. A comment that starts with `PR:` is for the pull request: the agent polishes it and the
  extension publishes it. A discussion has a **Publish to PR** button.
- **Pull request threads are synced** with Azure DevOps and GitHub: existing threads appear in the diff, your
  replies and resolves go to the host. Before publishing, the extension checks that the pull request head still equals
  the reviewed head; if the author pushed, nothing is published until the review is updated.
- **Warnings** in the view: the clone is not at the head commit, reviewed files have uncommitted changes, the pull
  request moved, a review file is invalid.

Start a review in the Chat view in agent mode: *"walk me through &lt;PR link&gt; step by step"*.

## Quick start

1. **Check the tools:** git, the .NET 10 runtime, Node.js 18+ (TypeScript changes only), GitHub Copilot Chat in
   **agent** mode; for a pull request, the Azure DevOps MCP server or the GitHub CLI (see [Requirements](#requirements)).
   On startup the extension offers to install what is missing.
2. **Start:** open the clone, then in the chat ask *"walk me through this PR &lt;link&gt; step by step"*, or name a
   branch and its target: *"walk me through feature/refunds against main"*.
3. **Read:** **Immersive Code Review** in the Source Control side bar lists the steps; click a file for its diff.
4. **Comment** in the diff: plain text is a discussion with the agent, `PR:` publishes to the pull request, and a
   discussion has **Publish to PR**.
5. **Continue:** say *"next"* or press **Ask Agent for Next Step**.
6. **Sign in:** GitHub and Azure DevOps use your VS Code accounts; for Azure DevOps you can run
   **Immersive Review: Set Azure DevOps Personal Access Token** instead.

The walkthrough opens after installation; reopen it any time with **Immersive Review: Open Walkthrough**.

## Review files

A review lives in `<git dir>/immersive-review/<id>/` of the reviewed clone (inside `.git`, so it never reaches a
commit), and these files are the source of truth:

| File | Content | Schema |
| --- | --- | --- |
| `review.json` | version, clone, pull request URL, creation time, presented-step plan, current step | `schemas/review.schema.json` |
| `cluster-changes.json` | the utility's output, unchanged | `schemas/cluster-changes.schema.json` |
| `comments.json` | every thread: explanations, discussions, PR drafts with publication requests, mirrored PR threads | `schemas/comments.schema.json` |

The extension validates them on load and when you edit them (`jsonValidation`), rejects unknown versions, and watches
the folder: an edit shows in the view and the diff right away. The agent acts on the review only through the
`review_*` tools; when the tools do not reach the agent, the skill stops and reports that instead of writing the files
itself. A review in the git dir of a workspace folder opens by itself; **Open Review Folder…** opens any other.

A review request starts a new review. When one already exists for the pull request or branch, the agent shows when it
was created and last changed, whether it reviewed the current head, and its progress and comments (`review_find`), then
asks whether to continue it or start a new one. A new one moves the old files to `<git dir>/immersive-review-archive/`.

When a comment cannot reach the chat, it waits in `comments.json` as pending: ask the agent to check the comments, or
run **Copy Pending Comments for Agent** and paste.

## Requirements

- GitHub Copilot Chat in agent mode.
- git; the .NET 10 runtime or newer; Node.js 18+ for TypeScript changes. The agent's `review_start` checks them.
- Reading a pull request (not needed for a branch against its target): the
  [Azure DevOps MCP server](https://github.com/microsoft/azure-devops-mcp) for Azure DevOps, the
  [GitHub CLI](https://cli.github.com/) signed in to the repository's host for GitHub.
- Azure DevOps thread sync: Microsoft sign-in in VS Code, or a personal access token with *Code (read & write)* set with
  **Immersive Review: Set Azure DevOps Personal Access Token**.
- GitHub thread sync: GitHub sign-in in VS Code.

On startup the extension checks what the workspace needs: git and .NET always, Node.js when it has a `tsconfig.json`,
the Azure DevOps MCP server when a git remote is on `dev.azure.com` or `*.visualstudio.com`, a signed-in GitHub CLI
when a remote is on `github.com`. When something is missing it asks, lists what it would do, and after you agree:

- installs git, .NET, Node.js and the GitHub CLI with winget (Windows) or Homebrew (macOS), otherwise opens the
  download page; then runs `gh auth login` in a terminal when the GitHub CLI is not signed in;
- adds the [remote Azure DevOps MCP server](https://learn.microsoft.com/azure/devops/mcp-server/remote-mcp-server)
  for the remote's organization (`https://mcp.dev.azure.com/<organization>`, read-only `repos` tools, no Node.js
  needed) to the VS Code profile's `mcp.json` and, when `~/.copilot` exists, to `~/.copilot/mcp-config.json`.
  An existing Azure DevOps MCP server (remote or `@azure-devops/mcp`) is kept.

**Don't Ask Again** turns the startup prompt off; **Immersive Review: Check Requirements** checks and installs any
time. A running agent may need a restart to see a newly installed tool or MCP server.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `immersiveReview.openLinksInDiff` | `true` | Replace a newly opened plain tab of a changed file with the review diff |
| `immersiveReview.prCommentPrefix` | `PR:` | Prefix that marks a new comment as a pull request comment |
| `immersiveReview.prSyncIntervalMinutes` | `5` | How often pull request threads are pulled; `0` turns it off |
| `immersiveReview.azureDevOps.tenantId` | | Entra tenant for Azure DevOps sign-in |
