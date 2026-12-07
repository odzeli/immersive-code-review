namespace ClusterChanges.Model;

/// <summary>
/// A diff-region in the sense of the paper: a contiguous sequence of changed lines that does not cross
/// more than one type or method. A git hunk is split into one or more regions.
/// </summary>
public sealed class DiffRegion
{
    public required string Id { get; init; }

    public required int HunkIndex { get; init; }

    public required FileChange File { get; init; }

    public required string Language { get; init; }

    public required LineRange OldRange { get; init; }

    public required LineRange NewRange { get; init; }

    public string? Container { get; init; }

    public string ContainerKind { get; init; } = ContainerKinds.File;

    /// <summary>The enclosing method shown in reports (new version first).</summary>
    public string? EnclosingMethod { get; init; }

    /// <summary>Methods (or properties) the region intersects in either version; used by SameEnclosingMethod.</summary>
    public IReadOnlySet<string> EnclosingMethods { get; init; } = new HashSet<string>();

    public IReadOnlySet<string> Defs { get; init; } = new HashSet<string>();

    public IReadOnlySet<string> Uses { get; init; } = new HashSet<string>();

    /// <summary>Uses that occur only on import / using lines of this region (weak evidence of a relation).</summary>
    public IReadOnlySet<string> ImportOnlyUses { get; init; } = new HashSet<string>();

    /// <summary>True when every analyzed changed line is a comment or blank: the region changes no code.</summary>
    public bool TriviaOnly { get; init; }

    /// <summary>True when the file has no semantic analyzer (configs, templates, SQL, ...).</summary>
    public bool IsNonCode { get; init; }
}
