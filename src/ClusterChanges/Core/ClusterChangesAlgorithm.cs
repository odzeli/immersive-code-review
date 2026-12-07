/*
 * Decision rationale: ClusterChanges partitioning (Barnett, Bird, Brunet, Lahiri — ICSE 2015, section III-B)
 *
 * What: Builds RelatedDiffs between diff-regions with the paper's three relations, takes the transitive
 *   closure with union-find and labels each partition trivial / non-trivial.
 *
 * Why: Steps must be deterministic and explainable; the grouping must not depend on an LLM.
 *
 * Decision: Implements the formulas literally:
 *   1. SameEnclosingMethod(f1, f2): both regions intersect the same method (or property), in either version.
 *   2. defUsesInDiffs: d ∈ defs(f1), u ∈ uses(f2), Def(u) = d, f1 ≠ f2.
 *      A naive UnionAll(defs ∪ uses) was rejected: it would wrongly join two regions that both only
 *      change the definition of d (no use) and regions that define and use d only inside themselves.
 *   3. useUsesInDiffs: Def(u1) = Def(u2) ∈ D, d ∉ defs(f) for every f, f1 ≠ f2.
 *   Analyzers only emit uses whose definition is in D (files of the changeset), so Def(u) ≠ ⊥ holds.
 *   Keys are namespaced by language, so C# and TypeScript regions never relate (as in the paper).
 *
 * Consequences:
 *   - Trivial = all regions in one method ("in-method"), or a single region outside any method.
 *   - Relations carry a strength (extension, not in the paper): "weak" when every link rests on a use that only
 *     appears on import lines or on a definition change made only of comments/blank lines. Weak relations still
 *     join regions, exactly as the paper requires; the flag only informs readers and layering.
 *   - groupNonCodeByFile is an opt-in extension (not in the paper) that merges hunks of files
 *     without an analyzer when they belong to the same file.
 */
using ClusterChanges.Model;

namespace ClusterChanges.Core;

public static class RelationRules
{
    public const string SameEnclosingMethod = "same-enclosing-method";
    public const string DefUse = "def-use";
    public const string UseUse = "use-use";
    public const string SameNonCodeFile = "same-non-code-file";
}

public static class StepKinds
{
    public const string NonTrivial = "non-trivial";
    public const string TrivialInMethod = "trivial-in-method";
    public const string TrivialOutsideMethod = "trivial-outside-method";
    public const string NonCode = "non-code";
}

public static class RelationStrength
{
    public const string Strong = "strong";

    /// <summary>Every link of the relation rests on an import-only use or a comment-only definition change.</summary>
    public const string Weak = "weak";
}

public sealed record Relation(
    string Rule,
    string Symbol,
    IReadOnlyList<string> Regions,
    IReadOnlyList<string>? DefinedIn = null,
    IReadOnlyList<string>? UsedIn = null,
    string Strength = RelationStrength.Strong,
    IReadOnlyList<string>? ImportOnlyUses = null,
    IReadOnlyList<string>? TriviaDefinitions = null);

public sealed record Step(int Id, bool Trivial, string Kind, IReadOnlyList<DiffRegion> Regions, IReadOnlyList<Relation> Relations);

public sealed record PartitionOptions(bool GroupNonCodeByFile = false);

public static class ClusterChangesAlgorithm
{
    public static IReadOnlyList<Step> Partition(IReadOnlyList<DiffRegion> regions, PartitionOptions? options = null)
    {
        options ??= new PartitionOptions();
        var uf = new UnionFind(regions.Count);
        var relations = new List<(int Anchor, Relation Relation)>();

        var byMethod = GroupBy(regions, r => r.EnclosingMethods);
        var definedIn = GroupBy(regions, r => r.Defs);
        var usedIn = GroupBy(regions, r => r.Uses);

        foreach (var (method, members) in byMethod)
        {
            if (members.Count < 2)
            {
                continue;
            }

            uf.UnionAll(members);
            relations.Add((members[0], new Relation(RelationRules.SameEnclosingMethod, Unqualify(method), Ids(regions, members))));
        }

        foreach (var (symbol, defs) in definedIn)
        {
            if (!usedIn.TryGetValue(symbol, out var uses))
            {
                continue;
            }

            var raw = Unqualify(symbol);
            var linkedDefs = new SortedSet<int>();
            var linkedUses = new SortedSet<int>();
            var strong = false;
            foreach (var u in uses)
            {
                foreach (var d in defs)
                {
                    if (d == u)
                    {
                        continue;
                    }

                    uf.Union(d, u);
                    linkedDefs.Add(d);
                    linkedUses.Add(u);
                    strong |= !regions[d].TriviaOnly && !regions[u].ImportOnlyUses.Contains(raw);
                }
            }

            if (linkedDefs.Count > 0)
            {
                var all = linkedDefs.Union(linkedUses).Order().ToList();
                relations.Add((all[0], new Relation(
                    RelationRules.DefUse,
                    raw,
                    Ids(regions, all),
                    Ids(regions, linkedDefs),
                    Ids(regions, linkedUses),
                    strong ? RelationStrength.Strong : RelationStrength.Weak,
                    NonEmpty(Ids(regions, linkedUses.Where(u => regions[u].ImportOnlyUses.Contains(raw)))),
                    NonEmpty(Ids(regions, linkedDefs.Where(d => regions[d].TriviaOnly))))));
            }
        }

        foreach (var (symbol, uses) in usedIn)
        {
            if (definedIn.ContainsKey(symbol) || uses.Count < 2)
            {
                continue;
            }

            var raw = Unqualify(symbol);
            var importOnly = uses.Where(u => regions[u].ImportOnlyUses.Contains(raw)).ToList();
            uf.UnionAll(uses);
            relations.Add((uses[0], new Relation(
                RelationRules.UseUse,
                raw,
                Ids(regions, uses),
                Strength: uses.Count - importOnly.Count >= 2 ? RelationStrength.Strong : RelationStrength.Weak,
                ImportOnlyUses: NonEmpty(Ids(regions, importOnly)))));
        }

        if (options.GroupNonCodeByFile)
        {
            var byFile = GroupBy(regions, r => r.IsNonCode ? [r.File.DisplayPath] : []);
            foreach (var (file, members) in byFile)
            {
                if (members.Count < 2)
                {
                    continue;
                }

                uf.UnionAll(members);
                relations.Add((members[0], new Relation(RelationRules.SameNonCodeFile, file, Ids(regions, members))));
            }
        }

        var components = uf.Components();
        var steps = new List<(IReadOnlyList<int> Members, bool Trivial, string Kind, List<Relation> Relations)>();
        var componentOf = new Dictionary<int, int>();
        foreach (var component in components)
        {
            var (trivial, kind) = Classify(component.Select(i => regions[i]).ToList());
            var stepRelations = new List<Relation>();
            foreach (var member in component)
            {
                componentOf[member] = steps.Count;
            }

            steps.Add((component, trivial, kind, stepRelations));
        }

        foreach (var (anchor, relation) in relations)
        {
            steps[componentOf[anchor]].Relations.Add(relation);
        }

        return steps
            .OrderBy(s => s.Trivial)
            .ThenBy(s => s.Kind == StepKinds.NonCode)
            .ThenBy(s => s.Members[0])
            .Select((s, index) => new Step(
                index + 1,
                s.Trivial,
                s.Kind,
                s.Members.Select(i => regions[i]).ToList(),
                s.Relations))
            .ToList();
    }

    /// <summary>Paper, III-B3: trivial partitions are fully inside one method, or a single region outside any method.</summary>
    public static (bool Trivial, string Kind) Classify(IReadOnlyList<DiffRegion> members)
    {
        if (members.All(r => r.IsNonCode))
        {
            return (true, StepKinds.NonCode);
        }

        var common = new HashSet<string>(members[0].EnclosingMethods, StringComparer.Ordinal);
        foreach (var member in members.Skip(1))
        {
            common.IntersectWith(member.EnclosingMethods);
        }

        if (common.Count > 0 && members.All(r => r.Language == members[0].Language))
        {
            return (true, StepKinds.TrivialInMethod);
        }

        if (members.Count == 1)
        {
            return (true, StepKinds.TrivialOutsideMethod);
        }

        return (false, StepKinds.NonTrivial);
    }

    private static Dictionary<string, List<int>> GroupBy(IReadOnlyList<DiffRegion> regions, Func<DiffRegion, IEnumerable<string>> keys)
    {
        var map = new Dictionary<string, List<int>>(StringComparer.Ordinal);
        for (var i = 0; i < regions.Count; i++)
        {
            foreach (var key in keys(regions[i]).Distinct(StringComparer.Ordinal))
            {
                var qualified = regions[i].Language + "|" + key;
                if (!map.TryGetValue(qualified, out var list))
                {
                    list = [];
                    map[qualified] = list;
                }

                list.Add(i);
            }
        }

        return map;
    }

    private static string Unqualify(string key) => key[(key.IndexOf('|') + 1)..];

    private static IReadOnlyList<string>? NonEmpty(IReadOnlyList<string> ids) => ids.Count == 0 ? null : ids;

    private static IReadOnlyList<string> Ids(IReadOnlyList<DiffRegion> regions, IEnumerable<int> indices) =>
        indices.Select(i => regions[i].Id).ToList();
}
