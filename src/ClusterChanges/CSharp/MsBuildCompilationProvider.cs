/*
 * Decision rationale: MSBuildWorkspace-based compilations (opt-in C# mode)
 *
 * What: Restores (optionally) and opens a solution or project in a worktree with MSBuildWorkspace and
 *   returns semantic models of the changed documents.
 *
 * Why: Full-fidelity binding (conditional compilation, generators, transitive packages) for teams whose
 *   solutions restore reliably; this is the approach described in the design notes.
 *
 * Decision: Opt-in via --compilation msbuild because it requires `dotnet restore` of both versions and is
 *   slow; the synthetic provider is the default. Workspace failures are reported as diagnostics, not errors,
 *   because Roslyn still binds best-effort.
 *
 * Consequences:
 *   - Needs a .NET SDK compatible with the solution; restore needs network/feeds access.
 *   - NuGetAudit, TreatWarningsAsErrors and analyzers are switched off for restore and evaluation, because
 *     repository policies (e.g. vulnerable-package warnings as errors) otherwise abort the load.
 *   - Documents linked into several projects use the first project's model.
 */
using System.Diagnostics;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.MSBuild;

namespace ClusterChanges.CSharp;

public sealed class MsBuildCompilationProvider(string solutionRelativePath, bool restore) : ICompilationProvider
{
    // Repository policies (audit, warnings-as-errors, analyzers) must not stop a read-only semantic analysis.
    private static readonly Dictionary<string, string> AnalysisProperties = new()
    {
        ["NuGetAudit"] = "false",
        ["TreatWarningsAsErrors"] = "false",
        ["RunAnalyzers"] = "false",
    };

    public async Task<IReadOnlyDictionary<string, SemanticModel>> LoadAsync(
        string root,
        IReadOnlyCollection<string> relativePaths,
        string repoRoot,
        IList<string> diagnostics,
        CancellationToken cancellationToken)
    {
        var result = new Dictionary<string, SemanticModel>(PathKeys.Comparer);
        var entry = PathKeys.Combine(root, solutionRelativePath);
        if (!File.Exists(entry))
        {
            diagnostics.Add($"C#: {solutionRelativePath} does not exist in {root}; C# files are not analyzed for this side.");
            return result;
        }

        if (restore)
        {
            await RestoreAsync(entry, diagnostics, cancellationToken);
        }

        var wanted = relativePaths.ToDictionary(rel => PathKeys.Combine(root, rel), rel => rel, PathKeys.Comparer);
        var workspace = MSBuildWorkspace.Create(AnalysisProperties);
        workspace.RegisterWorkspaceFailedHandler(e =>
        {
            if (e.Diagnostic.Kind == WorkspaceDiagnosticKind.Failure)
            {
                diagnostics.Add($"C# (msbuild): {e.Diagnostic.Message}");
            }
        });

        var projects = entry.EndsWith(".csproj", StringComparison.OrdinalIgnoreCase)
            ? (await workspace.OpenProjectAsync(entry, cancellationToken: cancellationToken)).Solution.Projects
            : (await workspace.OpenSolutionAsync(entry, cancellationToken: cancellationToken)).Projects;

        foreach (var project in projects)
        {
            foreach (var document in project.Documents)
            {
                if (document.FilePath is null || !wanted.TryGetValue(PathKeys.Full(document.FilePath), out var rel) || result.ContainsKey(rel))
                {
                    continue;
                }

                var model = await document.GetSemanticModelAsync(cancellationToken);
                if (model is not null)
                {
                    result[rel] = model;
                }
            }
        }

        foreach (var rel in relativePaths.Where(r => !result.ContainsKey(r)))
        {
            diagnostics.Add($"C# (msbuild): {rel} is not part of any loaded project.");
        }

        return result;
    }

    private static async Task RestoreAsync(string entry, IList<string> diagnostics, CancellationToken cancellationToken)
    {
        var psi = new ProcessStartInfo("dotnet")
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            WorkingDirectory = Path.GetDirectoryName(entry)!,
        };
        psi.ArgumentList.Add("restore");
        psi.ArgumentList.Add(entry);
        psi.ArgumentList.Add("--nologo");
        foreach (var (name, value) in AnalysisProperties)
        {
            psi.ArgumentList.Add($"-p:{name}={value}");
        }
        using var process = Process.Start(psi)!;
        var stdout = process.StandardOutput.ReadToEndAsync(cancellationToken);
        var stderr = process.StandardError.ReadToEndAsync(cancellationToken);
        await process.WaitForExitAsync(cancellationToken);
        if (process.ExitCode != 0)
        {
            diagnostics.Add($"C# (msbuild): dotnet restore failed for {entry}: {(await stdout).Trim()} {(await stderr).Trim()}".Trim());
        }
    }
}
