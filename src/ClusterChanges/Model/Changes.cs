namespace ClusterChanges.Model;

public enum FileChangeKind
{
    Modified,
    Added,
    Deleted,
    Renamed,
    Copied,
}

/// <summary>A git hunk produced by <c>git diff --unified=0</c>; counts follow git semantics (count 0 means "after line Start").</summary>
public sealed record Hunk(int Index, int OldStart, int OldCount, int NewStart, int NewCount)
{
    public IEnumerable<int> OldLines => Enumerable.Range(OldStart, OldCount);

    public IEnumerable<int> NewLines => Enumerable.Range(NewStart, NewCount);
}

public sealed record FileChange(
    string? OldPath,
    string? NewPath,
    FileChangeKind Kind,
    bool IsBinary,
    IReadOnlyList<Hunk> Hunks)
{
    /// <summary>The path used to identify the file in reports: the new path, or the old one for deleted files.</summary>
    public string DisplayPath => NewPath ?? OldPath ?? string.Empty;
}

public sealed record LineRange(int Start, int Count);
