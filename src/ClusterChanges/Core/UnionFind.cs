/*
 * Decision rationale: Union-find for partitioning diff-regions
 *
 * What: Disjoint-set structure over region indices; Components() returns the connected components.
 *
 * Why: The paper defines steps as the reflexive, symmetric and transitive closure of RelatedDiffs.
 *   Union-find computes exactly that closure in near-linear time without materializing every edge.
 *
 * Decision: Path halving + union by size. A graph library plus BFS was rejected as unnecessary weight.
 *
 * Consequences:
 *   - Components are returned ordered by their smallest member index, so output order is deterministic.
 */
namespace ClusterChanges.Core;

public sealed class UnionFind
{
    private readonly int[] parent;
    private readonly int[] size;

    public UnionFind(int count)
    {
        parent = new int[count];
        size = new int[count];
        for (var i = 0; i < count; i++)
        {
            parent[i] = i;
            size[i] = 1;
        }
    }

    public int Find(int x)
    {
        while (parent[x] != x)
        {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }

        return x;
    }

    public void Union(int a, int b)
    {
        var ra = Find(a);
        var rb = Find(b);
        if (ra == rb)
        {
            return;
        }

        if (size[ra] < size[rb])
        {
            (ra, rb) = (rb, ra);
        }

        parent[rb] = ra;
        size[ra] += size[rb];
    }

    public void UnionAll(IEnumerable<int> items)
    {
        int? first = null;
        foreach (var item in items)
        {
            if (first is null)
            {
                first = item;
            }
            else
            {
                Union(first.Value, item);
            }
        }
    }

    public IReadOnlyList<IReadOnlyList<int>> Components()
    {
        var groups = new Dictionary<int, List<int>>();
        for (var i = 0; i < parent.Length; i++)
        {
            var root = Find(i);
            if (!groups.TryGetValue(root, out var list))
            {
                list = [];
                groups[root] = list;
            }

            list.Add(i);
        }

        return groups.Values.OrderBy(g => g[0]).Select(g => (IReadOnlyList<int>)g).ToList();
    }
}
