using Microsoft.CodeAnalysis;

namespace ClusterChanges.CSharp;

/// <summary>Produces semantic models for the changed C# files of one checked-out version.</summary>
public interface ICompilationProvider
{
    /// <param name="root">Worktree root.</param>
    /// <param name="relativePaths">Repository-relative paths (forward slashes) of changed .cs files on this side.</param>
    /// <param name="repoRoot">The user's repository, used as a fallback for restore artifacts.</param>
    /// <param name="diagnostics">Sink for non-fatal problems.</param>
    Task<IReadOnlyDictionary<string, SemanticModel>> LoadAsync(
        string root,
        IReadOnlyCollection<string> relativePaths,
        string repoRoot,
        IList<string> diagnostics,
        CancellationToken cancellationToken);
}

internal static class PathKeys
{
    public static readonly StringComparer Comparer = OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;

    public static string Full(string path) => Path.GetFullPath(path).Replace('\\', '/');

    public static string Relative(string root, string fullPath) =>
        Path.GetRelativePath(root, fullPath).Replace('\\', '/');

    public static string Combine(string root, string relativePath) =>
        Full(Path.Combine(root, relativePath.Replace('/', Path.DirectorySeparatorChar)));
}
