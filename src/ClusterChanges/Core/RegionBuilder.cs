/*
 * Decision rationale: Turning git hunks into paper-style diff-regions
 *
 * What: Splits each hunk at type/method boundaries using per-line container facts and attaches the
 *   union of per-line defs/uses to each resulting region.
 *
 * Why: The paper splits diff-regions "that cross type and method boundaries so that no diff-region crosses
 *   more than one type or method". Git hunks do not respect those boundaries.
 *
 * Decision: Analyzers report facts per changed line; regions are runs of consecutive lines with the same
 *   container. Because a region is a set of whole lines, span(f) ∩ span(d) ≠ ∅ iff some line of f
 *   intersects d, so defs(f)/uses(f) are exact unions of line facts. Old-side runs are paired with new-side
 *   runs of the same container (in order); leftovers between those anchors are paired by position when they are
 *   the same container kind (renamed member), so a modified method stays one region. A region then intersects
 *   the enclosing method of each version. Computing facts per region
 *   inside each analyzer was rejected because the splitting logic would be duplicated in C# and TypeScript.
 *
 * Consequences:
 *   - With afterOnly the old side contributes structure (container / enclosing method) but no defs/uses,
 *     which mirrors the paper analyzing only after-files.
 *   - Regions also carry TriviaOnly (only comments/blank lines) and ImportOnlyUses (uses seen only on import
 *     lines); they mark weak relations in the report but never change the partition.
 *   - Whitespace-only lines join the neighbouring run (a deviation from literal splitting that avoids steps
 *     consisting of a blank separator line).
 *   - Zero-line sides get a git-style anchor (count 0 = "after line Start").
 */
using ClusterChanges.Model;

namespace ClusterChanges.Core;

public static class RegionBuilder
{
    private const string FileLevelKey = "\u0000file";

    public static IReadOnlyList<DiffRegion> Build(
        FileChange file,
        Hunk hunk,
        string language,
        IReadOnlyDictionary<int, LineFacts>? oldFacts,
        IReadOnlyDictionary<int, LineFacts>? newFacts,
        bool afterOnly,
        Func<string> nextId)
    {
        if (oldFacts is null && newFacts is null)
        {
            return
            [
                new DiffRegion
                {
                    Id = nextId(),
                    HunkIndex = hunk.Index,
                    File = file,
                    Language = language,
                    OldRange = new LineRange(hunk.OldStart, hunk.OldCount),
                    NewRange = new LineRange(hunk.NewStart, hunk.NewCount),
                    IsNonCode = true,
                },
            ];
        }

        var oldRuns = Runs(hunk.OldLines, oldFacts);
        var newRuns = Runs(hunk.NewLines, newFacts);
        var pairs = Pair(oldRuns, newRuns);

        var regions = new List<DiffRegion>(pairs.Count);
        var lastOld = hunk.OldCount == 0 ? hunk.OldStart : hunk.OldStart - 1;
        var lastNew = hunk.NewCount == 0 ? hunk.NewStart : hunk.NewStart - 1;
        foreach (var (oldRun, newRun) in pairs)
        {
            var oldRange = oldRun is null ? new LineRange(lastOld, 0) : new LineRange(oldRun.Lines[0], oldRun.Lines.Count);
            var newRange = newRun is null ? new LineRange(lastNew, 0) : new LineRange(newRun.Lines[0], newRun.Lines.Count);
            if (oldRun is not null)
            {
                lastOld = oldRun.Lines[^1];
            }

            if (newRun is not null)
            {
                lastNew = newRun.Lines[^1];
            }

            var shape = newRun ?? oldRun!;
            var defs = new HashSet<string>(StringComparer.Ordinal);
            var uses = new HashSet<string>(StringComparer.Ordinal);
            var codeUses = new HashSet<string>(StringComparer.Ordinal);
            var counted = new List<Run>();
            if (newRun is not null)
            {
                counted.Add(newRun);
            }

            if (oldRun is not null && !afterOnly)
            {
                counted.Add(oldRun);
            }

            foreach (var run in counted)
            {
                run.Collect(defs, uses, codeUses);
            }

            var facts = counted.SelectMany(r => r.Facts).ToList();
            regions.Add(new DiffRegion
            {
                Id = nextId(),
                HunkIndex = hunk.Index,
                File = file,
                Language = language,
                OldRange = oldRange,
                NewRange = newRange,
                Container = shape.Container,
                ContainerKind = shape.ContainerKind,
                EnclosingMethods = new[] { newRun?.EnclosingMethod, oldRun?.EnclosingMethod }.OfType<string>().ToHashSet(StringComparer.Ordinal),
                EnclosingMethod = newRun?.EnclosingMethod ?? oldRun?.EnclosingMethod,
                Defs = defs,
                Uses = uses,
                ImportOnlyUses = uses.Except(codeUses).ToHashSet(StringComparer.Ordinal),
                TriviaOnly = facts.Count > 0 && facts.All(f => f.Trivia),
            });
        }

        return regions;
    }

    private static List<Run> Runs(IEnumerable<int> lines, IReadOnlyDictionary<int, LineFacts>? facts)
    {
        var entries = lines.Select(line =>
        {
            LineFacts? fact = null;
            facts?.TryGetValue(line, out fact);
            return (Line: line, Fact: fact);
        }).ToList();

        // Whitespace-only lines carry no code: they adopt the structure of the nearest non-blank line of the
        // same hunk side (previous first), so a blank separator never becomes a region of its own.
        for (var i = 0; i < entries.Count; i++)
        {
            if (entries[i].Fact is not { Blank: true } blank)
            {
                continue;
            }

            var donor = entries.Take(i).LastOrDefault(e => e.Fact is { Blank: false }).Fact
                        ?? entries.Skip(i + 1).FirstOrDefault(e => e.Fact is { Blank: false }).Fact;
            if (donor is not null)
            {
                entries[i] = (entries[i].Line, blank with
                {
                    Container = donor.Container,
                    ContainerKind = donor.ContainerKind,
                    EnclosingMethod = donor.EnclosingMethod,
                });
            }
        }

        var runs = new List<Run>();
        foreach (var (line, fact) in entries)
        {
            var key = fact?.Container ?? FileLevelKey;
            if (runs.Count > 0 && runs[^1].Key == key)
            {
                runs[^1].Add(line, fact);
                continue;
            }

            var run = new Run(key, fact?.Container, fact?.ContainerKind ?? ContainerKinds.File);
            run.Add(line, fact);
            runs.Add(run);
        }

        return runs;
    }

    private static List<(Run? Old, Run? New)> Pair(List<Run> oldRuns, List<Run> newRuns)
    {
        // 1. Anchor old/new runs of the same container, in order.
        var anchors = new List<(int Old, int New)>();
        var next = 0;
        for (var i = 0; i < oldRuns.Count; i++)
        {
            for (var k = next; k < newRuns.Count; k++)
            {
                if (newRuns[k].Key == oldRuns[i].Key)
                {
                    anchors.Add((i, k));
                    next = k + 1;
                    break;
                }
            }
        }

        anchors.Add((oldRuns.Count, newRuns.Count));

        // 2. Between anchors, pair the remaining runs by position when they are the same kind of container
        //    (a renamed member or type), so one modified line never becomes two regions.
        var result = new List<(Run?, Run?)>();
        int oldIndex = 0, newIndex = 0;
        foreach (var (anchorOld, anchorNew) in anchors)
        {
            var oldGap = oldRuns.GetRange(oldIndex, anchorOld - oldIndex);
            var newGap = newRuns.GetRange(newIndex, anchorNew - newIndex);
            var j = 0;
            for (; j < Math.Min(oldGap.Count, newGap.Count) && oldGap[j].ContainerKind == newGap[j].ContainerKind; j++)
            {
                result.Add((oldGap[j], newGap[j]));
            }

            result.AddRange(oldGap.Skip(j).Select(r => ((Run?)r, (Run?)null)));
            result.AddRange(newGap.Skip(j).Select(r => ((Run?)null, (Run?)r)));
            if (anchorOld < oldRuns.Count)
            {
                result.Add((oldRuns[anchorOld], newRuns[anchorNew]));
            }

            oldIndex = anchorOld + 1;
            newIndex = anchorNew + 1;
        }

        return result;
    }

    private sealed class Run(string key, string? container, string containerKind)
    {
        private readonly List<LineFacts> facts = [];

        public string Key { get; } = key;

        public string? Container { get; } = container;

        public string ContainerKind { get; } = containerKind;

        public List<int> Lines { get; } = [];

        public string? EnclosingMethod => facts.Select(f => f.EnclosingMethod).FirstOrDefault(m => m is not null);

        public void Add(int line, LineFacts? fact)
        {
            Lines.Add(line);
            if (fact is not null)
            {
                facts.Add(fact);
            }
        }

        public IReadOnlyList<LineFacts> Facts => facts;

        public void Collect(HashSet<string> defs, HashSet<string> uses, HashSet<string> codeUses)
        {
            foreach (var fact in facts)
            {
                defs.UnionWith(fact.Defs);
                uses.UnionWith(fact.Uses);
                if (!fact.Import)
                {
                    codeUses.UnionWith(fact.Uses);
                }
            }
        }
    }
}
