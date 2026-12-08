# immersive-code-review

Step-by-step pull request review for GitHub Copilot agents. Give the agent an Azure DevOps or GitHub PR link and
say *"walk me through this PR step by step"*.

- The bundled `cluster-changes` utility splits the PR into review steps by def-use links between the changed C# and
  TypeScript code. The split is deterministic: no LLM takes part in it.
- The agent shows one step per turn. Each step explains why the change was made, where it fits, what it changes in
  the running system, and what to check. The changed lines get review comments.
- Comment on a line in the diff to ask a question, or start the comment with `PR:` to have it posted to the PR.

The skill writes its review into review files that the Immersive Code Review extension for VS Code shows in real
diffs; the extension also ships this skill, so installing the extension is the recommended route.

Requirements: the .NET 10 runtime or newer, git, Node.js 18+ (TypeScript files). For reading Azure DevOps PRs, the
Azure DevOps MCP server; for GitHub PRs, the GitHub CLI (`gh`).

Source, documentation and license: https://github.com/odzeli/immersive-code-review
