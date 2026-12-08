# What you need

| Tool | Why | Check |
| --- | --- | --- |
| **git** | diffs and file versions | `git --version` |
| **.NET 10 runtime** or newer | runs `cluster-changes`, which splits the change into review steps | `dotnet --list-runtimes` |
| **Node.js 18+** | analyzes TypeScript changes (only needed when the change has `.ts` files) | `node --version` |
| **GitHub Copilot Chat** in **agent** mode | the agent plans and explains the steps | the mode picker under the chat input |

The `cluster-changes` utility and the `immersive-code-review` skill ship inside this extension; nothing else to install.
When something is missing, the agent says what to install when the review starts.
