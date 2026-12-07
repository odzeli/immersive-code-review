using ClusterChanges.Core;
using ClusterChanges.Model;

namespace ClusterChanges.Tests;

public class ClusterChangesAlgorithmTests
{
    private static readonly FileChange File = new("a.cs", "a.cs", FileChangeKind.Modified, false, []);

    private static DiffRegion Region(string id, string? method = null, string[]? defs = null, string[]? uses = null, string language = "csharp", bool nonCode = false, string? file = null, string[]? importOnly = null, bool trivia = false) => new()
    {
        Id = id,
        HunkIndex = 0,
        File = file is null ? File : File with { OldPath = file, NewPath = file },
        Language = language,
        OldRange = new LineRange(1, 1),
        NewRange = new LineRange(1, 1),
        EnclosingMethod = method,
        EnclosingMethods = method is null ? new HashSet<string>() : new HashSet<string> { method },
        ContainerKind = method is null ? ContainerKinds.Type : ContainerKinds.Method,
        Defs = (defs ?? []).ToHashSet(),
        Uses = (uses ?? []).Concat(importOnly ?? []).ToHashSet(),
        ImportOnlyUses = (importOnly ?? []).ToHashSet(),
        TriviaOnly = trivia,
        IsNonCode = nonCode,
    };

    private static string[][] Groups(IReadOnlyList<Step> steps) =>
        steps.Select(s => s.Regions.Select(r => r.Id).Order().ToArray()).OrderBy(g => g[0]).ToArray();

    [Fact]
    public void DefUse_links_definition_change_with_use_change()
    {
        var steps = ClusterChangesAlgorithm.Partition([Region("a", "M:A", defs: ["M:A"]), Region("b", "M:B", uses: ["M:A"]), Region("c", "M:C")]);

        Assert.Equal([["a", "b"], ["c"]], Groups(steps));
        var relation = Assert.Single(steps.Single(s => s.Regions.Count == 2).Relations);
        Assert.Equal(RelationRules.DefUse, relation.Rule);
        Assert.Equal(["a"], relation.DefinedIn);
        Assert.Equal(["b"], relation.UsedIn);
    }

    [Fact]
    public void Regions_that_only_change_the_same_definition_are_not_related()
    {
        // Both regions intersect type T (e.g. two members edited) but nobody uses T: defUsesInDiffs is empty.
        var steps = ClusterChangesAlgorithm.Partition([Region("a", "M:T.A", defs: ["T:T", "M:T.A"]), Region("b", "M:T.B", defs: ["T:T", "M:T.B"])]);

        Assert.Equal([["a"], ["b"]], Groups(steps));
    }

    [Fact]
    public void Definition_and_use_inside_one_region_do_not_relate_it_to_anything()
    {
        var steps = ClusterChangesAlgorithm.Partition([Region("a", null, defs: ["F:X"], uses: ["F:X"]), Region("b", null)]);

        Assert.Equal([["a"], ["b"]], Groups(steps));
    }

    [Fact]
    public void UseUse_links_uses_of_an_unchanged_changeset_definition()
    {
        var steps = ClusterChangesAlgorithm.Partition([Region("a", "M:A", uses: ["M:Helper"]), Region("b", "M:B", uses: ["M:Helper"])]);

        var step = Assert.Single(steps);
        Assert.False(step.Trivial);
        Assert.Equal(RelationRules.UseUse, Assert.Single(step.Relations).Rule);
    }

    [Fact]
    public void Relations_never_cross_languages()
    {
        var steps = ClusterChangesAlgorithm.Partition([Region("a", "X", defs: ["K"], language: "csharp"), Region("b", "X", uses: ["K"], language: "typescript")]);

        Assert.Equal(2, steps.Count);
    }

    [Fact]
    public void Transitive_closure_merges_chains()
    {
        var steps = ClusterChangesAlgorithm.Partition([
            Region("a", "M:A", defs: ["M:A"]),
            Region("b", "M:B", uses: ["M:A"], defs: ["M:B"]),
            Region("c", "M:C", uses: ["M:B"]),
        ]);

        Assert.Equal([["a", "b", "c"]], Groups(steps));
    }

    [Fact]
    public void Classifies_trivial_and_non_trivial_partitions_as_in_the_paper()
    {
        var steps = ClusterChangesAlgorithm.Partition([
            Region("m1", "M:Same"),
            Region("m2", "M:Same"),
            Region("out", null),
            Region("x", "M:X", defs: ["M:X"]),
            Region("field", null, uses: ["M:X"]),
            Region("json", null, language: "other", nonCode: true),
        ]);

        var byFirst = steps.ToDictionary(s => s.Regions[0].Id);
        Assert.Equal(StepKinds.TrivialInMethod, byFirst["m1"].Kind);
        Assert.Equal(StepKinds.TrivialOutsideMethod, byFirst["out"].Kind);
        Assert.Equal(StepKinds.NonTrivial, byFirst["x"].Kind);
        Assert.Equal(StepKinds.NonCode, byFirst["json"].Kind);
        Assert.Equal(StepKinds.NonTrivial, steps[0].Kind);
        Assert.Equal(StepKinds.NonCode, steps[^1].Kind);
    }

    [Fact]
    public void Non_code_hunks_are_grouped_by_file_only_when_requested()
    {
        DiffRegion[] regions = [Region("a", null, language: "other", nonCode: true, file: "x.json"), Region("b", null, language: "other", nonCode: true, file: "x.json")];

        Assert.Equal(2, ClusterChangesAlgorithm.Partition(regions).Count);
        var grouped = Assert.Single(ClusterChangesAlgorithm.Partition(regions, new PartitionOptions(GroupNonCodeByFile: true)));
        Assert.Equal(RelationRules.SameNonCodeFile, Assert.Single(grouped.Relations).Rule);
    }

    [Fact]
    public void Import_only_uses_and_comment_only_definitions_still_relate_but_are_weak()
    {
        var steps = ClusterChangesAlgorithm.Partition([
            Region("doc", null, defs: ["T:Svc"], trivia: true),
            Region("import", null, importOnly: ["T:Svc"]),
            Region("def", "M:A", defs: ["M:A"]),
            Region("call", "M:B", uses: ["M:A"]),
        ]);

        var relations = steps.SelectMany(s => s.Relations).ToDictionary(r => r.Symbol);
        Assert.Equal(2, steps.Count);
        Assert.Equal(RelationStrength.Weak, relations["T:Svc"].Strength);
        Assert.Equal(["import"], relations["T:Svc"].ImportOnlyUses);
        Assert.Equal(["doc"], relations["T:Svc"].TriviaDefinitions);
        Assert.Equal(RelationStrength.Strong, relations["M:A"].Strength);
    }

    [Fact]
    public void Use_use_is_strong_only_with_two_uses_in_code()
    {
        var weak = ClusterChangesAlgorithm.Partition([Region("a", "M:A", importOnly: ["M:H"]), Region("b", "M:B", uses: ["M:H"])]);
        var strong = ClusterChangesAlgorithm.Partition([Region("a", "M:A", uses: ["M:H"]), Region("b", "M:B", uses: ["M:H"])]);

        Assert.Equal(RelationStrength.Weak, Assert.Single(Assert.Single(weak).Relations).Strength);
        Assert.Equal(RelationStrength.Strong, Assert.Single(Assert.Single(strong).Relations).Strength);
    }

    [Fact]
    public void Layers_order_files_from_providers_to_consumers_and_collapse_cycles()
    {
        var step = Assert.Single(ClusterChangesAlgorithm.Partition([
            Region("model", null, defs: ["T:Dto"], file: "Dto.cs"),
            Region("svc", "M:Svc.Get", defs: ["M:Svc.Get"], uses: ["T:Dto"], file: "Svc.cs"),
            Region("api", "M:Api.Get", uses: ["M:Svc.Get"], file: "Api.cs"),
            Region("x", "M:X", defs: ["M:X"], uses: ["M:Y"], file: "X.cs"),
            Region("y", "M:Y", defs: ["M:Y"], uses: ["M:X", "T:Dto"], file: "Y.cs"),
        ]));

        var layers = StepLayering.Compute(step);

        Assert.Equal(
            [["Dto.cs"], ["Svc.cs", "X.cs+Y.cs"], ["Api.cs"]],
            layers.Select(l => l.Units.Select(u => string.Join('+', u.Files)).ToArray()).ToArray());
        var api = layers[2].Units[0];
        Assert.Equal("Svc.cs", Assert.Single(api.DependsOn).File);
        Assert.Equal(["M:Svc.Get"], api.DependsOn[0].Symbols);
    }
}
