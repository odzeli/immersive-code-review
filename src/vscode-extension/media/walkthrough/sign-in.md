# Sign in to Azure DevOps and GitHub

The extension reads and writes pull request threads itself:

- **GitHub**: the GitHub account you are signed in with in VS Code (Accounts menu). VS Code asks on first use.
- **Azure DevOps**: the Microsoft account in VS Code. If your organization blocks it, set a **personal access token**
  with scope *Code (read & write)*. It is stored in VS Code's secret storage. If sign-in picks the wrong tenant, set
  `immersiveReview.azureDevOps.tenantId`.

The agent reads the PR itself (base and head commits) through the Azure DevOps MCP server or the GitHub CLI (`gh`).
