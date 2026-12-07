/*
 * Decision rationale: Reading order inside a step (def-use layers)
 *
 * What: Orders the files of one step into layers. Layer 0 holds files that use nothing changed by other files of
 *   the step (contracts, models, new modules); a file in layer k uses definitions changed in layers < k. Files
 *   that use each other (a cycle) form one unit.
 *
 * Why: A strict ClusterChanges step can be large when a feature is genuinely connected (e.g. a new module used
 *   everywhere). Splitting it would contradict the paper; reading it provider-first makes it reviewable like a
 *   small stack of PRs.
 *
 * Decision: Direction comes only from def-use (definition → use); same-method and use-use carry no direction.
 *   Granularity is the file: region-level layering was rejected because import blocks and whole-class definition
 *   spans scatter one file over many layers. Cycles are collapsed with Tarjan's SCC, and the layer is the longest
 *   provider chain above the unit. Weak links (import-only use, comment-only definition change) keep their
 *   direction and are reported per dependency.
 *
 * Consequences:
 *   - This is an extension: it never changes which regions form a step (disable with --no-layers).
 *   - Steps with a single file get no layers.
 */
namespace ClusterChanges.Core;

/// <param name="File">Provider file in an earlier layer.</param>
/// <param name="Symbols">Definitions changed in the provider and used by this unit.</param>
/// <param name="Strong">False when every link rests on an import-only use or a comment-only definition change.</param>
public sealed record LayerDependency(string File, IReadOnlyList<string> Symbols, bool Strong);

/// <param name="Files">One file, or several when they depend on each other (cycle).</param>
/// <param name="Regions">Region ids of these files, in diff order.</param>
public sealed record LayerUnit(IReadOnlyList<string> Files, IReadOnlyList<string> Regions, IReadOnlyList<LayerDependency> DependsOn);

public sealed record Layer(int Index, IReadOnlyList<LayerUnit> Units);

public static class StepLayering
{
    public static IReadOnlyList<Layer> Compute(Step step)
    {
        var regions = step.Regions;
        var byId = regions.ToDictionary(r => r.Id);
        var files = regions.Select(r => r.File.DisplayPath).Distinct().ToList();
        if (files.Count < 2)
        {
            return [];
        }

        var position = files.Select((f, i) => (f, i)).ToDictionary(x => x.f, x => x.i);
        var edges = new Dictionary<(string From, string To), (SortedSet<string> Symbols, bool Strong)>();
        foreach (var relation in step.Relations.Where(r => r.Rule == RelationRules.DefUse))
        {
            foreach (var d in relation.DefinedIn ?? [])
            {
                foreach (var u in relation.UsedIn ?? [])
                {
                    var from = byId[d].File.DisplayPath;
                    var to = byId[u].File.DisplayPath;
                    if (d == u || from == to)
                    {
                        continue;
                    }

                    var strong = !byId[d].TriviaOnly && !byId[u].ImportOnlyUses.Contains(relation.Symbol);
                    if (!edges.TryGetValue((from, to), out var edge))
                    {
                        edge = (new SortedSet<string>(StringComparer.Ordinal), false);
                    }

                    edge.Symbols.Add(relation.Symbol);
                    edges[(from, to)] = (edge.Symbols, edge.Strong || strong);
                }
            }
        }

        var successors = files.ToDictionary(f => f, f => edges.Keys.Where(e => e.From == f).Select(e => e.To).ToList());
        var componentOf = StronglyConnected(files, successors);
        var componentCount = componentOf.Values.Max() + 1;

        var providers = Enumerable.Range(0, componentCount).Select(_ => new HashSet<int>()).ToList();
        foreach (var (from, to) in edges.Keys)
        {
            if (componentOf[from] != componentOf[to])
            {
                providers[componentOf[to]].Add(componentOf[from]);
            }
        }

        var layerOf = new int?[componentCount];
        int LayerOf(int c) => layerOf[c] ??= providers[c].Count == 0 ? 0 : 1 + providers[c].Max(LayerOf);

        var units = Enumerable.Range(0, componentCount).Select(c =>
        {
            var members = files.Where(f => componentOf[f] == c).ToList();
            var dependsOn = edges
                .Where(e => componentOf[e.Key.To] == c && componentOf[e.Key.From] != c)
                .GroupBy(e => e.Key.From)
                .OrderBy(g => position[g.Key])
                .Select(g => new LayerDependency(
                    g.Key,
                    g.SelectMany(e => e.Value.Symbols).Distinct().Order(StringComparer.Ordinal).ToList(),
                    g.Any(e => e.Value.Strong)))
                .ToList();
            var unitRegions = regions.Where(r => members.Contains(r.File.DisplayPath)).Select(r => r.Id).ToList();
            return (Component: c, Unit: new LayerUnit(members, unitRegions, dependsOn), First: members.Min(f => position[f]));
        }).ToList();

        return units
            .GroupBy(u => LayerOf(u.Component))
            .OrderBy(g => g.Key)
            .Select(g => new Layer(g.Key, g.OrderBy(u => u.First).Select(u => u.Unit).ToList()))
            .ToList();
    }

    /// <summary>Tarjan's algorithm; returns the component index of every node.</summary>
    private static Dictionary<string, int> StronglyConnected(IReadOnlyList<string> nodes, IReadOnlyDictionary<string, List<string>> successors)
    {
        var index = new Dictionary<string, int>();
        var low = new Dictionary<string, int>();
        var stack = new Stack<string>();
        var onStack = new HashSet<string>();
        var component = new Dictionary<string, int>();
        var counter = 0;
        var components = 0;

        void Visit(string v)
        {
            index[v] = low[v] = counter++;
            stack.Push(v);
            onStack.Add(v);
            foreach (var w in successors[v])
            {
                if (!index.ContainsKey(w))
                {
                    Visit(w);
                    low[v] = Math.Min(low[v], low[w]);
                }
                else if (onStack.Contains(w))
                {
                    low[v] = Math.Min(low[v], index[w]);
                }
            }

            if (low[v] != index[v])
            {
                return;
            }

            string member;
            do
            {
                member = stack.Pop();
                onStack.Remove(member);
                component[member] = components;
            }
            while (member != v);
            components++;
        }

        foreach (var node in nodes)
        {
            if (!index.ContainsKey(node))
            {
                Visit(node);
            }
        }

        return component;
    }
}
