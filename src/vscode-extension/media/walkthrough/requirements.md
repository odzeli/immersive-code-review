# What you need

| Tool | Why | Needed when |
| --- | --- | --- |
| **git** | diffs and file versions | always |
| **.NET 10 runtime** or newer | runs `cluster-changes`, which splits the change into review steps | always |
| **Node.js 18+** | analyzes TypeScript changes | the workspace has a `tsconfig.json` |
| **Azure DevOps MCP server** | the agent reads the pull request | a workspace remote is on Azure DevOps |
| **GitHub CLI**, signed in | the agent reads the pull request | a workspace remote is on GitHub |
| **GitHub Copilot Chat** in **agent** mode | the agent plans and explains the steps | always |

The `cluster-changes` utility and the `immersive-code-review` skill ship inside this extension.

On startup the extension checks what this workspace needs. When something is missing, it asks first, lists what it
would run, and then installs it: winget on Windows, Homebrew on macOS, otherwise the download page opens. The Azure
DevOps MCP server is the remote one (`https://mcp.dev.azure.com/<organization>`, read-only pull request tools); it
goes to your VS Code `mcp.json` and, when you use the Copilot CLI, to `~/.copilot/mcp-config.json`.
Run **Immersive Review: Check Requirements** any time to check again.
