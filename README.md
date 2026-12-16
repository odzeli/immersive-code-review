# Immersive Code Review

[![build](https://github.com/odzeli/immersive-code-review/actions/workflows/build.yml/badge.svg)](https://github.com/odzeli/immersive-code-review/actions/workflows/build.yml)

Review a branch or a pull request in VS Code step by step, together with the Copilot agent. The repository holds:

- **Immersive Code Review for VS Code** ([`src/vscode-extension`](src/vscode-extension)): the extension. It shows the
  review in real diffs and gives the agent the `review_*` tools, and it ships the `immersive-code-review` skill
  ([`SKILL.md`](src/vscode-extension/skills/immersive-code-review/SKILL.md)) together with the `cluster-changes`
  utility. The skill walks you through the change one step per turn and explains each step as a change to the running
  system: why it was made, where it fits, what it affects, and what to check.
- **`cluster-changes`** ([`src/ClusterChanges`](src/ClusterChanges), [`src/ts-analyzer`](src/ts-analyzer)): the .NET
  utility the skill runs to cut the change into those steps. It implements the **ClusterChanges** algorithm (Barnett,
  Bird, Brunet, Lahiri, *Helping Developers Help Themselves: Automatic Decomposition of Code Review Changesets*,
  ICSE 2015) for C# (Roslyn) and TypeScript/Angular (TypeScript Compiler API).

The steps are deterministic: no LLM takes part in the grouping, and the JSON records the rule and the symbol that put
two hunks into one step. The agent only orders, explains and reviews the steps.
[How it works, in plain words](docs/how-it-works.md).

## Install

The extension is not on the Marketplace; install it from a VSIX:

1. Get `immersive-code-review.vsix`: download the `immersive-code-review-vsix` artifact of the latest run of the
   [build workflow](https://github.com/odzeli/immersive-code-review/actions/workflows/build.yml), or build it from a
   clone with `pwsh ./build.ps1 -Package` (see [Develop](#develop)).
2. `code --install-extension immersive-code-review.vsix` (`code-insiders` for Insiders), or **Extensions: Install from
   VSIX…** in VS Code.

One install brings everything: the extension contributes the skill to the chat (`contributes.chatSkills`), and the
skill's `tool/` folder holds the `cluster-changes` binaries, the TypeScript analyzer and the utility's docs.

**Requirements** on the machine that runs the agent:

- GitHub Copilot Chat in **agent** mode;
- git; the .NET 10 runtime or newer; Node.js 18+ for TypeScript changes (`review_start` checks them and says what to
  install);
- for reading Azure DevOps PRs, the [Azure DevOps MCP server](https://github.com/microsoft/azure-devops-mcp);
  for GitHub PRs, the [GitHub CLI](https://cli.github.com/) signed in to the repository's host;
- for syncing PR threads, a Microsoft (Azure DevOps) or GitHub account signed in to VS Code, or an Azure DevOps
  personal access token set with **Immersive Review: Set Azure DevOps Personal Access Token**.

On startup the extension checks what the workspace needs (git and .NET always, Node.js for a TypeScript workspace, the
Azure DevOps MCP server or a signed-in GitHub CLI depending on the git remotes) and, after the user agrees, installs
what is missing; **Immersive Review: Check Requirements** runs the same check any time. See the
[extension README](src/vscode-extension/README.md#requirements).

The Chat view in agent mode is where the tools are known to reach the agent; the manifest also opts in to the Agents
window (`capabilities.agentsWindow`). The skill works only through the extension's `review_*` tools: when they do not
reach the agent, it stops with a failure report instead of writing the review files itself.

## Use

Open the clone and ask the agent in the chat, for example *"walk me through https://github.com/owner/repo/pull/42 step
by step"*, or name a branch and its target: *"walk me through feature/refunds against main"*.

The agent finds or prepares a local working copy on the PR branch, runs the utility, plans the steps, starts the
review, shows the first step and waits. Say *"next"* (or press **Ask Agent for Next Step**) to continue, ask questions
in between, or comment on the lines in the diff.

A review request starts a new review. When one already exists for the PR or branch, the agent shows when it was
created and last changed, whether it reviewed the current head, and its progress and comments (`review_find`), then
asks whether to continue it or start a new one; a new one archives the old files to `<git dir>/immersive-review-archive/`.

## What the extension shows

- **Immersive Code Review** in the Source Control side bar lists the review steps with their files, and **All
  changes**. A click opens the diff of the whole file: the merge-base version on the left, the working file on the
  right.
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
- **Warnings** in the view: the clone is not at the head commit, reviewed files have uncommitted changes, the PR
  moved, a review file is invalid.

Settings and commands: [extension README](src/vscode-extension/README.md).

**Review files are the source of truth.** A review lives in `<git dir>/immersive-review/<id>/` of the reviewed clone,
so it never reaches a commit:

| File | Content |
| --- | --- |
| `review.json` | version, clone, PR URL, creation time, the presented-step plan, the current step |
| `cluster-changes.json` | the utility's output, unchanged |
| `comments.json` | every thread in the diff: explanations, discussions, PR drafts with publication requests, mirrored PR threads |

Each file has a JSON Schema in [`src/vscode-extension/schemas`](src/vscode-extension/schemas). The extension
validates the files on load, shows schema errors when you edit them in VS Code, rejects unknown versions, and watches
the folder. The agent changes the review only through the `review_*` tools, thin wrappers over these files.

## The utility

The extension ships the utility; to build or run it from a clone you need the .NET SDK 10, git and Node.js 18+
(`dotnet build` also builds the TypeScript analyzer with npm). Running it needs the .NET 10 runtime or newer, and
Node.js 18+ only for TypeScript files.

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
| `--base <rev>` | Required. What to compare against (target branch or commit). The diff starts at `merge-base(base, head)` |
| `--head <rev>` | PR branch or commit (default: `HEAD`) |
| `--no-merge-base` | Compare against `--base` directly, without merge-base |
| `--after-only` | Strict paper mode: definitions and uses come from the new version only |
| `--compilation synthetic\|msbuild` | How C# semantics are built (see below). Default: `synthetic` |
| `--solution <path>` | `.sln`/`.slnx`/`.csproj` for `msbuild`, relative to the repository root |
| `--no-restore` | Skip `dotnet restore` in `msbuild` mode |
| `--languages csharp,typescript` | Languages to analyze |
| `--exclude <glob>` | Extra exclusion filter (repeatable) |
| `--no-default-excludes` | Keep generated code |
| `--exclude-tests` | Remove test files from the steps **and from the analysis**: `*Tests.cs`, `*Test.cs`, `*.spec.ts(x)`, `*.test.ts(x)` and everything under `tests/`, `Tests/`, `test/`, `Test/`, `*.Tests/`, `*.Test/`, `*.UnitTests/`, `*.IntegrationTests/`, `__tests__/`, `__mocks__/` (case-sensitive) |
| `--group-non-code-by-file` | Extension: hunks of one non-code file form one step |
| `--no-layers` | Omit reading layers (`layers`) from the steps |
| `--output <file>` | Write the JSON to a file instead of stdout |
| `--verbose` | Add `defs`/`uses`/`importOnlyUses` of every hunk to the JSON |
| `--keep-worktrees` | Keep the temporary worktrees (for debugging) |
| `--node <path>` | Path to Node.js |
| `-h`, `--help` | Show the usage |

Exit codes: `0` success, `1` argument error, `2` runtime error. Progress goes to stderr, JSON to stdout or `--output`.

## JSON format

```jsonc
{
  "tool": "cluster-changes", "version": "0.1.0", "algorithm": "ClusterChanges (Barnett, Bird, Brunet, Lahiri, ICSE 2015)",
  "repo": "/path/to/repo", "base": "origin/main", "head": "feature/my-pr",   // as given on the command line
  "baseCommit": "<merge-base sha>", "headCommit": "<sha>",
  "options": { "mergeBase": true, "afterOnly": false, "compilation": "synthetic", "groupNonCodeByFile": false,
               "layers": true, "excludeTests": false, "languages": ["csharp", "typescript"], "excludes": ["*.g.cs", "…"] },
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
`layers` give the reading order. Domain ordering and the explanations are the skill's job.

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

By design, the agent following the skill adds these links on top of the deterministic steps.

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
  Model/        changes, diff regions, per-line facts (the analyzer contract)
  Output/       JSON model
src/ts-analyzer/  TypeScript Compiler API (typescript 6.x; 7.x has no JS API), bundled by esbuild into one file
src/vscode-extension/  the VS Code extension
  src/          review tree, diffs, comments, PR sync (pr/), review_* agent tools; src/core/ has no VS Code dependency
  skills/immersive-code-review/  SKILL.md; tool/ is build output: the published utility (cluster-changes/, ts-analyzer/)
  schemas/      JSON Schemas of the review files
docs/how-it-works.md  how it all works, in plain words
tests/ClusterChanges.Tests/  unit tests of the core and end-to-end tests on temporary git repositories
build.ps1         publishes the utility into the skill's tool/ and, with -Package, builds the VSIX
```

The analyzer contract is per-line facts ([Facts.cs](src/ClusterChanges/Model/Facts.cs)): container, enclosing method,
`defs`, `uses`, and flags for blank lines, comment lines (`trivia`) and import/using lines (`import`).
One .NET core does the region cutting and the rules for both languages.
Other tools can call `analyze()` from `src/ts-analyzer` directly.

## Develop

```shell
dotnet test                 # the TypeScript end-to-end test is skipped without Node.js
pwsh ./build.ps1            # publish the utility into src/vscode-extension/skills/immersive-code-review/tool/
pwsh ./build.ps1 -Package   # also test the extension and package src/vscode-extension/dist/immersive-code-review.vsix
```

Extension development, in `src/vscode-extension`: `npm install`, then `npm test` (unit tests of `src/core` and the
schemas) and `npm run watch`. Run `./build.ps1` once first: the skill needs its `tool/` folder. Press F5 with that
folder open to start an Extension Development Host; it loads the skill from `skills/`, so edits to `SKILL.md` apply
from the next chat session. `npm run package` builds the VSIX from what is there and fails when `tool/` is missing.

The [build workflow](.github/workflows/build.yml) runs the tests and packages the VSIX on every push to `main` and on
pull requests; the VSIX is the `immersive-code-review-vsix` artifact of the run. The extension's version is `version`
in [package.json](src/vscode-extension/package.json).

## License

[MIT](LICENSE). The utility shipped in the extension bundles third-party components; see
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
