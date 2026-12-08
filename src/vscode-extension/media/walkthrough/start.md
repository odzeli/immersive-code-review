# Start a review

1. Open the repository (a clone or a worktree) in VS Code.
2. Open the chat, switch to **agent** mode and ask:
   - a pull request: *"walk me through this PR step by step https://dev.azure.com/org/project/_git/repo/pullrequest/123"*
   - or a branch without a PR: *"walk me through feature/refunds against main step by step"*
3. The agent checks out the branch (only in a clean working copy), runs `cluster-changes`, plans the steps and
   presents **step 1**.

The review is saved in `.git/immersive-review/` of the clone, so it never reaches a commit and survives a restart.
