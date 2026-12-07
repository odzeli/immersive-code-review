# immersive-code-review

Step-by-step pull request review for GitHub Copilot agents. Give the agent an Azure DevOps or GitHub PR link and
say *"walk me through this PR step by step"*.

- The bundled `cluster-changes` utility splits the PR into review steps by def-use links between the changed C# and
  TypeScript code. The split is deterministic: no LLM takes part in it.
- The agent shows one step per turn. Each step explains why the change was made, where it fits, what it changes in
  the running system, and what to check. The changed lines get review comments.
- Comment on a line to ask a question, or address the comment to the author to post it to the PR.

Requirements: .NET SDK 10+, git, Node.js 18+ (TypeScript files). For Azure DevOps PRs, the Azure DevOps MCP server;
for GitHub PRs, the GitHub CLI (`gh`).

Source, documentation and license: https://github.com/odzeli/immersive-code-review
