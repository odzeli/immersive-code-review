using ClusterChanges.Core;
using ClusterChanges.Model;

namespace ClusterChanges.Tests;

public class RegionBuilderTests
{
    private static readonly FileChange File = new("a.cs", "a.cs", FileChangeKind.Modified, false, []);

    private static LineFacts Line(int line, string? container, string kind = ContainerKinds.Method, string[]? defs = null, string[]? uses = null, bool blank = false) =>
        new(line, container, kind, kind == ContainerKinds.Method ? container : null, defs ?? [], uses ?? [], blank);

    private static IReadOnlyList<DiffRegion> Build(Hunk hunk, LineFacts[] oldFacts, LineFacts[] newFacts, bool afterOnly = false)
    {
        var id = 0;
        return RegionBuilder.Build(File, hunk, "csharp", oldFacts.ToDictionary(f => f.Line), newFacts.ToDictionary(f => f.Line), afterOnly, () => $"r{++id}");
    }

    [Fact]
    public void Splits_a_hunk_at_method_boundaries()
    {
        var regions = Build(
            new Hunk(0, 10, 0, 10, 4),
            [],
            [Line(10, "M:A", uses: ["F:x"]), Line(11, "T:C", ContainerKinds.Type), Line(12, "M:B", defs: ["M:B"]), Line(13, "M:B")]);

        Assert.Equal(3, regions.Count);
        Assert.Equal(new LineRange(10, 1), regions[0].NewRange);
        Assert.Equal("M:A", regions[0].EnclosingMethod);
        Assert.Null(regions[1].EnclosingMethod);
        Assert.Equal(new LineRange(12, 2), regions[2].NewRange);
        Assert.Contains("M:B", regions[2].Defs);
        Assert.All(regions, r => Assert.Equal(new LineRange(10, 0), r.OldRange));
    }

    [Fact]
    public void Pairs_old_and_new_lines_of_the_same_container()
    {
        var regions = Build(
            new Hunk(0, 5, 2, 5, 3),
            [Line(5, "M:A", uses: ["M:Old"]), Line(6, "M:B")],
            [Line(5, "M:A"), Line(6, "M:New"), Line(7, "M:B")]);

        Assert.Equal(["M:A", "M:New", "M:B"], regions.Select(r => r.Container));
        Assert.Equal(new LineRange(5, 1), regions[0].OldRange);
        Assert.Contains("M:Old", regions[0].Uses);
        Assert.Equal(new LineRange(5, 0), regions[1].OldRange);
        Assert.Equal(new LineRange(6, 1), regions[2].OldRange);
    }

    [Fact]
    public void A_renamed_member_stays_one_region_that_belongs_to_both_versions_of_the_method()
    {
        var regions = Build(
            new Hunk(0, 5, 1, 5, 1),
            [Line(5, "M:C.OldName")],
            [Line(5, "M:C.NewName")]);

        var region = Assert.Single(regions);
        Assert.Equal(["M:C.NewName", "M:C.OldName"], region.EnclosingMethods.Order(StringComparer.Ordinal));
    }

    [Fact]
    public void After_only_ignores_old_side_defs_and_uses()
    {
        var regions = Build(new Hunk(0, 5, 1, 4, 0), [Line(5, "M:A", defs: ["M:A"], uses: ["M:X"])], [], afterOnly: true);

        var region = Assert.Single(regions);
        Assert.Equal("M:A", region.EnclosingMethod);
        Assert.Empty(region.Defs);
        Assert.Empty(region.Uses);
    }

    [Fact]
    public void Blank_lines_join_the_neighbouring_region()
    {
        var regions = Build(
            new Hunk(0, 0, 0, 3, 3),
            [],
            [Line(3, "T:C", ContainerKinds.Type, blank: true), Line(4, "M:New"), Line(5, "M:New")]);

        var region = Assert.Single(regions);
        Assert.Equal(new LineRange(3, 3), region.NewRange);
        Assert.Equal("M:New", region.EnclosingMethod);
    }

    [Fact]
    public void Region_knows_uses_seen_only_on_import_lines_and_comment_only_changes()
    {
        var regions = Build(
            new Hunk(0, 0, 0, 1, 3),
            [],
            [
                new LineFacts(1, null, ContainerKinds.File, null, [], ["T:A", "T:B"], Import: true),
                new LineFacts(2, null, ContainerKinds.File, null, [], ["T:B"]),
                new LineFacts(3, null, ContainerKinds.File, null, [], [], Trivia: true),
            ]);
        var comment = Build(new Hunk(0, 0, 0, 7, 1), [], [new LineFacts(7, "T:C", ContainerKinds.Type, null, ["T:C"], [], Trivia: true)]);

        var region = Assert.Single(regions);
        Assert.Equal(["T:A"], region.ImportOnlyUses);
        Assert.False(region.TriviaOnly);
        Assert.True(Assert.Single(comment).TriviaOnly);
    }

    [Fact]
    public void Files_without_analyzer_become_one_non_code_region_per_hunk()
    {
        var id = 0;
        var regions = RegionBuilder.Build(File, new Hunk(3, 1, 2, 1, 2), "other", null, null, false, () => $"r{++id}");

        var region = Assert.Single(regions);
        Assert.True(region.IsNonCode);
        Assert.Equal(3, region.HunkIndex);
    }
}
