using System.Text.Json.Serialization;

namespace ClusterChanges.Output;

public sealed record Report
{
    public string Tool { get; init; } = "cluster-changes";

    public required string Version { get; init; }

    public string Algorithm { get; init; } = "ClusterChanges (Barnett, Bird, Brunet, Lahiri, ICSE 2015)";

    public required string Repo { get; init; }

    public required string Base { get; init; }

    public required string Head { get; init; }

    /// <summary>The commit the diff is computed from (merge-base of base and head unless --no-merge-base).</summary>
    public required string BaseCommit { get; init; }

    public required string HeadCommit { get; init; }

    public required ReportOptions Options { get; init; }

    public required ReportSummary Summary { get; init; }

    public required IReadOnlyList<ReportStep> Steps { get; init; }

    public required IReadOnlyList<ExcludedFile> Excluded { get; init; }

    public required IReadOnlyList<UnclusteredFile> Unclustered { get; init; }

    public required IReadOnlyList<string> Diagnostics { get; init; }
}

public sealed record ReportOptions(
    bool MergeBase,
    bool AfterOnly,
    string Compilation,
    bool GroupNonCodeByFile,
    bool Layers,
    bool ExcludeTests,
    IReadOnlyList<string> Languages,
    IReadOnlyList<string> Excludes);

public sealed record ReportSummary(int Files, int Hunks, int Regions, int Steps, int NonTrivialSteps, int TrivialSteps);

public sealed record ReportStep(
    int Id,
    bool Trivial,
    string Kind,
    IReadOnlyList<string> Languages,
    IReadOnlyList<ReportHunk> Hunks,
    IReadOnlyList<ReportRelation> Relations,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<ReportLayer>? Layers = null);

public sealed record ReportLayer(int Layer, IReadOnlyList<ReportLayerUnit> Units);

public sealed record ReportLayerUnit(
    IReadOnlyList<string> Files,
    IReadOnlyList<string> Hunks,
    IReadOnlyList<ReportDependency> DependsOn);

public sealed record ReportDependency(string File, IReadOnlyList<string> Symbols, string Strength);

public sealed record ReportHunk
{
    public required string Id { get; init; }

    public required string File { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? OldFile { get; init; }

    public required string Language { get; init; }

    public required int GitHunk { get; init; }

    public required ReportRange OldRange { get; init; }

    public required ReportRange NewRange { get; init; }

    public required string ContainerKind { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Container { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? EnclosingMethod { get; init; }

    /// <summary>Only comments / blank lines changed; written only when true.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool TriviaOnly { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<string>? Defs { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<string>? Uses { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<string>? ImportOnlyUses { get; init; }
}

public sealed record ReportRange(int Start, int Count);

public sealed record ReportRelation(
    string Rule,
    string Symbol,
    IReadOnlyList<string> Hunks,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<string>? DefinedIn,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<string>? UsedIn,
    string Strength,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<string>? ImportOnlyUses,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<string>? TriviaDefinitions);

public sealed record ExcludedFile(string File, string Pattern, int Hunks);

public sealed record UnclusteredFile(string File, string? OldFile, string Change, string Reason);
