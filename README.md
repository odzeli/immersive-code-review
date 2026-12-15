# immersive-code-review

[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_plugin-0098FF?logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode%3A%2F%2Fchat-plugin%2Finstall%3Fsource%3Dodzeli%252Fimmersive-code-review%26plugin%3Dimmersive-code-review)
[![Install in VS Code Insiders](https://img.shields.io/badge/VS_Code_Insiders-Install_plugin-24bfa5?logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode-insiders%3A%2F%2Fchat-plugin%2Finstall%3Fsource%3Dodzeli%252Fimmersive-code-review%26plugin%3Dimmersive-code-review)

Three things live in this repository:

- **Immersive Code Review for VS Code** (`src/vscode-extension`): the extension that carries the review. It ships
  the `immersive-code-review` skill with the `cluster-changes` utility and shows the review in real diffs.
  [Details below](#the-vs-code-extension).
- **`immersive-code-review`**: the same skill as a GitHub Copilot agent plugin (`plugin/`, the skill's one source).
  It walks you through a pull request one review step per turn, and explains each step as a change to the running
  system: why it was made, where it fits, what it affects, and what to check.
- **`cluster-changes`**: the .NET utility the skill runs to cut a PR into those steps. It implements the
  **ClusterChanges** algorithm (Barnett, Bird, Brunet, Lahiri, *Helping Developers Help Themselves: Automatic
  Decomposition of Code Review Changesets*, ICSE 2015) for C# (Roslyn) and TypeScript/Angular (TypeScript Compiler API).

The steps are deterministic: no LLM takes part in the grouping, and the JSON records the rule and the symbol that put
two hunks into one step. The model only orders, explains and reviews the steps.
[How it works, in plain words](docs/how-it-works.md).

## Install the plugin

The plugin carries the same skill as the extension. The skill now writes its review into review files that the
extension shows, so install the extension ([below](#the-vs-code-extension)); the plugin route is kept for now.

**VS Code (Agents window or Chat):** click a badge above, or open
`vscode://chat-plugin/install?source=odzeli%2Fimmersive-code-review&plugin=immersive-code-review`.
VS Code asks you to confirm adding the `immersive-code-review` marketplace and installing the plugin.
Alternatively, run **Chat: Install Plugin from Source** and enter `https://github.com/odzeli/immersive-code-review`.

**GitHub Copilot CLI:**

```shell
copilot plugin marketplace add odzeli/immersive-code-review
copilot plugin install immersive-code-review@immersive-code-review
```

**Requirements** on the machine that runs the agent:

- .NET SDK 10 or newer and git;
- Node.js 18+ for TypeScript files;
- for Azure DevOps PRs, the [Azure DevOps MCP server](https://github.com/microsoft/azure-devops-mcp);
  for GitHub PRs, the [GitHub CLI](https://cli.github.com/) signed in to the repository's host.

**Use it:** give the agent a PR link, e.g. *"walk me through https://github.com/owner/repo/pull/42 step by step"*.
It finds or prepares a local clone on the PR branch, runs the utility, shows the plan and the first step, and waits.
Say *"next"* to continue, ask questions in between, or comment on the lines in the diff.

## The VS Code extension

One install brings everything: the extension contributes the `immersive-code-review` skill to the chat
(`contributes.chatSkills`), and the skill's `tool/` folder with the `cluster-changes` binaries and the TypeScript
analyzer. The agent runs the utility, plans the steps and writes the explanations; the extension shows them.

- **Immersive Code Review** in the Source Control side bar lists the review steps with their files, and **All changes**. A click
  opens the diff of the whole file: the merge-base version on the left, the working file on the right.
- **Links in chat open the diff.** A changed file opened as a plain tab (a `File.cs:42` link in the agent's answer)
  is replaced by the review diff at that line.
- **The agent's comments live in the diff**; the current step's comments are expanded, other steps folded.
- **Every comment you write goes to the agent** as a chat message. Plain text is a local discussion: the agent
  answers in chat and in the thread. Text that starts with `PR:` is for the pull request: the agent polishes it into
  English and the extension publishes it. A discussion has a **Publish to PR** button. When a comment cannot reach the
  chat, it waits in the review files; **Copy Pending Comments for Agent** puts the list on the clipboard.
- **Pull request threads sync** with Azure DevOps and GitHub (REST APIs, VS Code sign-in or an Azure DevOps PAT).
  Publishing is blocked when the PR head moved past the reviewed head. Without a PR (a branch against its target),
  PR comments stay as drafts until the PR exists.

**Review files are the source of truth.** A review lives in `<git dir>/immersive-review/<id>/` of the reviewed clone,
so it never reaches a commit:

| File | Content |
| --- | --- |
| `review.json` | version, clone, PR URL, creation time, the presented-step plan, the current step |
| `cluster-changes.json` | the utility's output, unchanged |
| `comments.json` | every thread in the diff: explanations, discussions, PR drafts with publication requests, mirrored PR threads |

Each file has a JSON Schema in [`src/vscode-extension/schemas`](src/vscode-extension/schemas). The extension
validates the files on load, shows schema errors when you edit them in VS Code, rejects unknown versions, and watches
the folder. The agent acts on the review only through the `review_*` agent tools, thin wrappers over these files; when
the tools do not reach the agent, the skill stops with a failure report instead of writing the files itself.

A review request starts a new review. When one already exists for the PR or branch, the agent shows when it was
created and last changed, whether it reviewed the current head, and its progress and comments (`review_find`), then
asks whether to continue it or start a new one; a new one archives the old files to `<git dir>/immersive-review-archive/`.

**Requirements:** git; the .NET 10 runtime or newer; Node.js 18+ for TypeScript changes (`review_start` checks them
and says what to install). For reading Azure DevOps PRs, the Azure DevOps MCP server; for GitHub, the GitHub CLI.

**Install:** build the VSIX (`pwsh ./build-plugin.ps1 -Extension`, or download the `immersive-code-review-vsix`
artifact of the plugin workflow), then `code --install-extension src/vscode-extension/dist/immersive-code-review.vsix`
(`code-insiders` for Insiders). The Chat view in agent mode is where the tools are known to reach the agent; the
manifest also opts in to the Agents window (`capabilities.agentsWindow`). See the
[extension README](src/vscode-extension/README.md) for settings and commands.

## The utility

Requirements: .NET SDK 10, git; Node.js 18+ for TypeScript.

```shell
dotnet build                      # also builds src/ts-analyzer (npm ci + esbuild)
dotnet run --project src/ClusterChanges -- --repo /path/to/repo --base origin/main --head feature/my-pr --output steps.json
```

As a `dotnet tool`:

```shell
dotnet pack src/ClusterChanges -c Release -o ./artifacts
dotnet tool install -g ClusterChanges --add-source ./artifacts
cluster-changes --repo . --base <sha|branch> --head <sha|branch>
```

### Options

| Option | Meaning |
| --- | --- |
| `--repo <path>` | Repository (default: current folder) |
| `--base <rev>` | What to compare against (target branch or commit). The diff starts at `merge-base(base, head)` |
| `--head <rev>` | PR branch or commit (default: `HEAD`) |
| `--no-merge-base` | Compare against `--base` directly, without merge-base |
| `--after-only` | Strict paper mode: definitions and uses come from the new version only |
| `--compilation synthetic\|msbuild` | How C# semantics are built (see below). Default: `synthetic` |
| `--solution <path>` | `.sln`/`.slnx`/`.csproj` for `msbuild`, relative to the repository root |
| `--no-restore` | Skip `dotnet restore` in `msbuild` mode |
| `--languages csharp,typescript` | Languages to analyze |
| `--exclude <glob>` | Extra exclusion filter (repeatable) |
| `--no-default-excludes` | Keep generated code |
| `--exclude-tests` | Remove test files from the steps **and from the analysis** (`*Tests.cs`, `*Test.cs`, `tests/`, `*.Tests/`, `*.spec.ts`, `*.test.ts`, `__tests__/`, `__mocks__/`; case-sensitive) |
| `--group-non-code-by-file` | Extension: hunks of one non-code file form one step |
| `--no-layers` | Omit reading layers (`layers`) from the steps |
| `--verbose` | Add `defs`/`uses`/`importOnlyUses` of every hunk to the JSON |
| `--keep-worktrees` | Keep the temporary worktrees (for debugging) |
| `--node <path>` | Path to Node.js |

Exit codes: `0` success, `1` argument error, `2` runtime error. Progress goes to stderr, JSON to stdout or `--output`.

## JSON format

```jsonc
{
  "baseCommit": "<merge-base sha>", "headCommit": "<sha>",
  "summary": { "files": 7, "hunks": 11, "regions": 12, "steps": 7, "nonTrivialSteps": 3, "trivialSteps": 4 },
  "steps": [
    {
      "id": 1,
      "trivial": false,
      "kind": "non-trivial",              // non-trivial | trivial-in-method | trivial-outside-method | non-code
      "languages": ["csharp"],
      "hunks": [                           // diff regions: git hunks cut at type/method boundaries
        {
          "id": "r1", "file": "Shop/OrdersController.cs", "oldFile": "...when renamed",
          "language": "csharp", "gitHunk": 0,
          "oldRange": { "start": 12, "count": 1 }, "newRange": { "start": 12, "count": 1 },  // git semantics: count 0 = "after line start"
          "containerKind": "method",       // method | type | file | none (non-code)
          "container": "M:Shop.OrdersController.Create(System.Int32)~System.Object",
          "enclosingMethod": "M:Shop.OrdersController.Create(System.Int32)~System.Object",
          "triviaOnly": true               // present only when just comments/blank lines changed
        }
      ],
      "relations": [                       // why these hunks share a step
        { "rule": "def-use", "symbol": "M:Shop.OrderService.Place(System.Int32,System.String)~System.Int32",
          "hunks": ["r1", "r9"], "definedIn": ["r9"], "usedIn": ["r1"],
          "strength": "strong",            // weak: every link rests on an import line or a comment-only edit
          "importOnlyUses": ["r4"],        // regions where the symbol appears only in import/using
          "triviaDefinitions": ["r7"] }    // regions where the definition changed only in comments
      ],
      "layers": [                          // reading order: suppliers before consumers (absent for single-file steps)
        { "layer": 0, "units": [ { "files": ["Shop/OrderService.cs"], "hunks": ["r9"], "dependsOn": [] } ] },
        { "layer": 1, "units": [ { "files": ["Shop/OrdersController.cs"], "hunks": ["r1"],
            "dependsOn": [ { "file": "Shop/OrderService.cs", "symbols": ["M:Shop.OrderService.Place(…)"], "strength": "strong" } ] } ] }
      ]
    }
  ],
  "excluded":    [ { "file": "Data/Migrations/20240101_Init.cs", "pattern": "**/Migrations/*.cs", "hunks": 1 },
                   { "file": "tests/Api.Tests/OrderTests.cs", "pattern": "test: **/tests/**", "hunks": 3 } ],
  "unclustered": [ { "file": "logo.png", "change": "modified", "reason": "binary" } ],   // files without hunks
  "diagnostics": []
}
```

C# symbol keys are `DocumentationCommentId` (`T:`, `M:`, `F:`, `P:`, `E:`); local variables are
`L:<method id>/<name>#<ordinal>`. TypeScript keys are `<path in the new version>#<declaration path>`,
e.g. `src/app/models/order.ts#OrderDto.currency`.

Step order: non-trivial, then trivial, then non-code; by diff position within each group. Inside a large step,
`layers` give the reading order. Domain ordering and the explanations are the plugin's job.

## How the algorithm is implemented (section III of the paper)

1. **Diff regions.** `git diff --unified=0 -M <merge-base> <head>` yields hunks without context. Each hunk is cut so
   that no region spans more than one type or method (III-A). A `git worktree` is created for both versions.
2. **D**: definitions of types, fields, methods (including constructors) and local variables anywhere in the changed
   files (III-B1). `Def(u) = ⊥` when the definition lies outside the changed files.
3. **defs(f)**: definitions whose span (the whole declaration) intersects the region, so editing a method body changes
   the method's definition. **uses(f)**: occurrences in the region that resolve to a definition in D (III-B2).
4. **RelatedDiffs** (III-B3), for `f1 ≠ f2`:
   - `SameEnclosingMethod`: both regions intersect the same method or property;
   - `defUsesInDiffs`: `d ∈ defs(f1)`, `u ∈ uses(f2)`, `Def(u) = d`;
   - `useUsesInDiffs`: `Def(u1) = Def(u2) ∈ D`, and `d` is in no region's `defs`.
5. **Steps**: the reflexive-symmetric-transitive closure (union-find).
   **Trivial** steps are those whose regions all lie in one method, or a single region outside methods.

A subtle point: rule 2 is not `UnionAll(defs ∪ uses)`. Two regions that both only change the definition of `S`
(say, two methods of one class, both intersecting the class) are not linked without a use of `S`. A region that both
defines and uses `S` links to nothing either.
Code: [ClusterChangesAlgorithm.cs](src/ClusterChanges/Core/ClusterChangesAlgorithm.cs).

## Deviations and extensions relative to the paper

| What | Paper | Here | How to get the strict behavior |
| --- | --- | --- | --- |
| Deleted lines | After-files only; deletions not represented (VI-A2) | The old version is analyzed too: deleting a method and deleting its call are linked | `--after-only` |
| Matching symbols across versions | — | `DocumentationCommentId` key; when the signature changed, a fallback key (kind + container + name), only on an unambiguous match | `--after-only` |
| C# compilation | Synthetic project from after-files + base .NET assemblies | Synthetic, but from whole projects (`.csproj`, `ProjectReference`), shared frameworks, NuGet from the main repository's `obj/project.assets.json`. This only improves reference resolution; `D` is still limited to the changed files | — |
| Blank lines | Regions are cut strictly at boundaries | Whitespace-only lines join the neighboring region of the hunk, so there are no "blank line removed" steps | — |
| Definition span | Declaration | Declaration + directly adjacent comments / XML doc / JSDoc | — |
| Member rename | — | The changed line stays one region and belongs to the method of both versions | — |
| TypeScript | C# only | Types: class/interface/enum/type; fields: properties, property signatures, enum members, constructor parameter properties; methods: methods, signatures, constructors, accessors, functions. Object literal keys are uses of the contextual type's property (like FindReferences) | `--languages csharp` |
| Non-code (json, html, csproj, sql) | Ignored | Each hunk is its own trivial `non-code` step | `--group-non-code-by-file` merges per file |
| Generated code | — | Excluded by default: `*.g.cs`, `*.g.i.cs`, `*.designer.cs`, `*.generated.cs`, `*.feature.cs`, `**/Migrations/*.cs`, `bin/`, `obj/`, npm/yarn/pnpm/NuGet lock files | `--no-default-excludes` |
| Tests | Treated as ordinary code | On request (`--exclude-tests`) removed before analysis: they become no steps and are not in `D`, so they do not link production code | omit the flag |
| Link strength | — | `strength: weak` when a link rests only on an import/using line or a comment-only edit. The link still merges regions; it is only a marker | — |
| Layers inside a step | — | `layers`: the step's files ordered along def-use (definers → users), cycles as one block. The partition into steps is unchanged | `--no-layers` |

Reference resolution is best-effort, as in the paper: only unambiguous bindings count (a symbol or a single candidate).
Unresolved code therefore loses links but never creates false ones.

## What strict ClusterChanges does not link

- C# and TypeScript to each other: a backend DTO and a frontend interface land in different steps.
- Interface ↔ implementation and virtual ↔ override (the paper's "missed relations"). Renaming an abstract method
  and its override gives two steps.
- Files without symbols: `.csproj`, `appsettings.json`, SQL, Angular HTML templates.
- DI registration by strings or reflection, configuration, dynamic dependencies.

By design, the model in the plugin adds these links on top of the deterministic steps.

## C# compilation modes

- **`synthetic`** (default): no `dotnet restore`, fast. On `jasontaylordev/CleanArchitecture` (`HEAD~60..HEAD`): 7 s.
- **`msbuild`**: `MSBuildWorkspace` opens `--solution` in both worktrees after `dotnet restore`. It honors conditional
  compilation, source generators and transitive packages. Slower: 51 s on the same range, with the same partition as
  `synthetic`. Repository policies (`NuGetAudit`, `TreatWarningsAsErrors`, analyzers) are switched off for the analysis.

## Repository layout

```
src/ClusterChanges/
  Git/          merge-base, `--unified=0 -M` parser, worktrees
  CSharp/       Roslyn: compilations (synthetic / msbuild), symbol keys, per-line facts
  TypeScript/   bridge to the Node analyzer
  Core/         regions, the three rules, union-find, classification, link strength, layers
  Cli/          orchestration, path filter (generated code, tests)
  Output/       JSON model
src/ts-analyzer/  TypeScript Compiler API (typescript 6.x; 7.x has no JS API), bundled by esbuild into one file
src/vscode-extension/  the VS Code extension: review tree, diffs, comments, PR sync, review_* agent tools
plugin/           the Copilot plugin; tool/ holds the published utility (cluster-changes/ and ts-analyzer/)
docs/how-it-works.md  how it all works, in plain words
tests/ClusterChanges.Tests/  unit tests of the core and end-to-end tests on temporary git repositories
```

The analyzer contract is per-line facts ([Facts.cs](src/ClusterChanges/Model/Facts.cs)): container, enclosing method,
`defs`, `uses`, and flags for blank lines, comment lines (`trivia`) and import/using lines (`import`).
One .NET core does the region cutting and the rules for both languages.
Other tools can call `analyze()` from `src/ts-analyzer` directly.

## Develop

```shell
dotnet test                       # the TypeScript end-to-end test is skipped without Node.js
pwsh ./build-plugin.ps1           # publish the utility into plugin/skills/immersive-code-review/tool/
pwsh ./build-plugin.ps1 -Install  # also register this clone as a local marketplace and install the plugin from it
pwsh ./build-plugin.ps1 -Extension  # also test and package the VS Code extension (VSIX with the skill and the utility)
```

Extension development: `npm install`, then `npm test` (unit tests of `src/core` and the schemas) and `npm run watch`
in `src/vscode-extension`; `npm run copy-skill` copies the skill from `plugin/` into the extension (edit the skill
only in `plugin/`). Press F5 with that folder open to start an Extension Development Host.

A plugin installed from a local marketplace is loaded live from `plugin/`, so edits to `SKILL.md` and rebuilds apply
from the next session. On every push to `main` that touches the utility, the
[plugin workflow](.github/workflows/plugin.yml) rebuilds `tool/` and commits it, because installs from GitHub take
the plugin exactly as it is in the repository. To release, bump `version` in
[plugin.json](plugin/plugin.json) and [marketplace.json](.github/plugin/marketplace.json).

## License

[MIT](LICENSE). The published utility bundles third-party components; see
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
