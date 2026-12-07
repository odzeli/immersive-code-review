using System.Text.Json.Serialization;

namespace ClusterChanges.Model;

public static class ContainerKinds
{
    public const string Method = "method";
    public const string Type = "type";
    public const string File = "file";
}

/// <summary>
/// Semantic facts about one changed line, produced by a language analyzer.
/// This is the contract shared by the in-process C# analyzer and the out-of-process TypeScript analyzer.
/// </summary>
/// <param name="Line">1-based line number in the side (old or new) the facts were computed for.</param>
/// <param name="Container">Stable key of the innermost type or method containing the line; null for file level.</param>
/// <param name="ContainerKind">One of <see cref="ContainerKinds"/>.</param>
/// <param name="EnclosingMethod">Stable key of the method or property whose span intersects the line, if any.</param>
/// <param name="Defs">Keys of definitions (types, fields, methods, locals) whose declaration span intersects the line.</param>
/// <param name="Uses">Keys of definitions from the changeset referenced by occurrences that intersect the line.</param>
/// <param name="Blank">True for whitespace-only lines; they join the neighbouring region instead of forming their own.</param>
/// <param name="Trivia">True when the line holds no code: blank, or only comments / documentation.</param>
/// <param name="Import">True when the line belongs to an import / using / export-from declaration.</param>
public sealed record LineFacts(
    [property: JsonPropertyName("line")] int Line,
    [property: JsonPropertyName("container")] string? Container,
    [property: JsonPropertyName("containerKind")] string ContainerKind,
    [property: JsonPropertyName("enclosingMethod")] string? EnclosingMethod,
    [property: JsonPropertyName("defs")] IReadOnlyList<string> Defs,
    [property: JsonPropertyName("uses")] IReadOnlyList<string> Uses,
    [property: JsonPropertyName("blank")] bool Blank = false,
    [property: JsonPropertyName("trivia")] bool Trivia = false,
    [property: JsonPropertyName("import")] bool Import = false);

public sealed record FileFacts(
    [property: JsonPropertyName("oldPath")] string? OldPath,
    [property: JsonPropertyName("newPath")] string? NewPath,
    [property: JsonPropertyName("old")] IReadOnlyList<LineFacts> Old,
    [property: JsonPropertyName("new")] IReadOnlyList<LineFacts> New);

public sealed record FileRequest(
    [property: JsonPropertyName("oldPath")] string? OldPath,
    [property: JsonPropertyName("newPath")] string? NewPath,
    [property: JsonPropertyName("oldLines")] IReadOnlyList<int> OldLines,
    [property: JsonPropertyName("newLines")] IReadOnlyList<int> NewLines);

/// <summary>Input of a language analyzer: both checked-out versions plus the changed lines of every file in that language.</summary>
/// <param name="OldRoot">Worktree of the base commit.</param>
/// <param name="NewRoot">Worktree of the head commit.</param>
/// <param name="RepoRoot">The user's repository; used only as a fallback for restored packages / node_modules.</param>
/// <param name="ChangedOldPaths">All files of this language present in the changeset on the old side (definition set D).</param>
/// <param name="ChangedNewPaths">All files of this language present in the changeset on the new side (definition set D).</param>
public sealed record AnalysisRequest(
    [property: JsonPropertyName("oldRoot")] string OldRoot,
    [property: JsonPropertyName("newRoot")] string NewRoot,
    [property: JsonPropertyName("repoRoot")] string RepoRoot,
    [property: JsonPropertyName("files")] IReadOnlyList<FileRequest> Files,
    [property: JsonPropertyName("changedOldPaths")] IReadOnlyList<string> ChangedOldPaths,
    [property: JsonPropertyName("changedNewPaths")] IReadOnlyList<string> ChangedNewPaths);

public sealed record AnalysisResult(
    [property: JsonPropertyName("files")] IReadOnlyList<FileFacts> Files,
    [property: JsonPropertyName("diagnostics")] IReadOnlyList<string> Diagnostics);
