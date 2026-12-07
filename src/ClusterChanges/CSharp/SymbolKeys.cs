/*
 * Decision rationale: Stable C# symbol keys across the two versions
 *
 * What: Produces string keys for definitions (DocumentationCommentId, or a member-relative key for locals and
 *   local functions) and canonicalizes old-version keys to new-version keys.
 *
 * Why: The two versions are separate compilations, so ISymbol identity cannot be compared. Comparing by key
 *   makes "definition changed in the old version, use changed in the new version" relatable.
 *
 * Decision: DocumentationCommentId.CreateDeclarationId is stable across compilations. When a signature changes
 *   the id changes too, so an old key missing on the new side falls back to (kind, canonical container, name,
 *   local ordinal) and is mapped only if that match is unique on both sides; ambiguous overloads keep their own
 *   key. Fuzzy matching (edit distance, body similarity) was rejected as non-deterministic.
 *
 * Consequences:
 *   - Renamed symbols are different definitions (as in the paper).
 *   - Locals are keyed as L:{member id}/{name}#{ordinal of same-named locals in the member}.
 */
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace ClusterChanges.CSharp;

internal sealed record SymbolIdentity(string Key, char Kind, string? Container, string Name, int Ordinal);

internal static class SymbolKeys
{
    public static ISymbol? Normalize(ISymbol? symbol)
    {
        if (symbol is IAliasSymbol alias)
        {
            symbol = alias.Target;
        }

        if (symbol is IMethodSymbol method)
        {
            method = method.ReducedFrom ?? method;
            method = method.PartialDefinitionPart ?? method;
            symbol = method;
        }

        if (symbol is IPropertySymbol { PartialDefinitionPart: { } propertyDefinition })
        {
            symbol = propertyDefinition;
        }

        return symbol?.OriginalDefinition;
    }

    /// <summary>Paper, III-B1: definitions of types, fields, methods (including constructors) and local variables.</summary>
    public static bool IsDefinitionKind(ISymbol symbol) => symbol switch
    {
        INamedTypeSymbol { IsImplicitlyDeclared: false } => true,
        IMethodSymbol m => m.MethodKind is MethodKind.Ordinary or MethodKind.Constructor or MethodKind.StaticConstructor
            or MethodKind.Destructor or MethodKind.UserDefinedOperator or MethodKind.Conversion or MethodKind.LocalFunction
            or MethodKind.ExplicitInterfaceImplementation,
        IFieldSymbol => true,
        IPropertySymbol => true,
        IEventSymbol => true,
        ILocalSymbol => true,
        _ => false,
    };

    public static bool IsLocalLike(ISymbol symbol) =>
        symbol is ILocalSymbol or IMethodSymbol { MethodKind: MethodKind.LocalFunction };

    public static SymbolIdentity? Identify(ISymbol symbol, LocalOrdinals ordinals)
    {
        if (IsLocalLike(symbol))
        {
            var member = ContainingMember(symbol);
            if (member is null)
            {
                return null;
            }

            var memberKey = DocumentationCommentId.CreateDeclarationId(member);
            if (memberKey is null)
            {
                return null;
            }

            var ordinal = ordinals.Ordinal(symbol);
            return new SymbolIdentity($"L:{memberKey}/{symbol.Name}#{ordinal}", 'L', memberKey, symbol.Name, ordinal);
        }

        var key = DocumentationCommentId.CreateDeclarationId(symbol);
        if (key is null)
        {
            return null;
        }

        var container = symbol.ContainingType is { } type
            ? DocumentationCommentId.CreateDeclarationId(type)
            : symbol.ContainingNamespace is { IsGlobalNamespace: false } ns ? "N:" + ns.ToDisplayString() : null;
        return new SymbolIdentity(key, key[0], container, symbol.MetadataName, 0);
    }

    private static ISymbol? ContainingMember(ISymbol symbol)
    {
        var current = symbol.ContainingSymbol;
        while (current is IMethodSymbol { MethodKind: MethodKind.AnonymousFunction or MethodKind.LocalFunction })
        {
            current = current.ContainingSymbol;
        }

        return current;
    }
}

/// <summary>Ordinal of a local among same-named locals declared in its containing member's syntax.</summary>
internal sealed class LocalOrdinals
{
    private readonly Dictionary<SyntaxNode, Dictionary<string, List<int>>> cache = [];

    public int Ordinal(ISymbol local)
    {
        var location = local.Locations.FirstOrDefault(l => l.IsInSource);
        if (location?.SourceTree is null)
        {
            return 0;
        }

        var root = location.SourceTree.GetRoot();
        var token = root.FindToken(location.SourceSpan.Start);
        var member = token.Parent?.AncestorsAndSelf().FirstOrDefault(n =>
            n is MemberDeclarationSyntax and not BaseNamespaceDeclarationSyntax and not TypeDeclarationSyntax
            || n is GlobalStatementSyntax
            || n is CompilationUnitSyntax);
        if (member is GlobalStatementSyntax)
        {
            member = member.Parent;
        }

        if (member is null)
        {
            return 0;
        }

        if (!cache.TryGetValue(member, out var byName))
        {
            byName = [];
            foreach (var t in member.DescendantTokens())
            {
                if (t.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.IdentifierToken) && IsLocalDeclarationIdentifier(t))
                {
                    if (!byName.TryGetValue(t.ValueText, out var list))
                    {
                        list = [];
                        byName[t.ValueText] = list;
                    }

                    list.Add(t.SpanStart);
                }
            }

            cache[member] = byName;
        }

        return byName.TryGetValue(local.Name, out var positions) ? Math.Max(0, positions.IndexOf(location.SourceSpan.Start)) : 0;
    }

    private static bool IsLocalDeclarationIdentifier(SyntaxToken token) => token.Parent switch
    {
        VariableDeclaratorSyntax v => v.Identifier == token && v.Parent?.Parent is not FieldDeclarationSyntax and not EventFieldDeclarationSyntax,
        SingleVariableDesignationSyntax s => s.Identifier == token,
        ForEachStatementSyntax f => f.Identifier == token,
        CatchDeclarationSyntax c => c.Identifier == token,
        LocalFunctionStatementSyntax l => l.Identifier == token,
        _ => false,
    };
}

/// <summary>Maps old-version keys to new-version keys (identity when the key exists on both sides).</summary>
internal sealed class KeyCanonicalizer
{
    private readonly Dictionary<string, SymbolIdentity> oldById;
    private readonly HashSet<string> newKeys;
    private readonly ILookup<(char, string?, string, int), SymbolIdentity> newOnlyBySignature;
    private readonly Dictionary<string, string> memo = new(StringComparer.Ordinal);

    public KeyCanonicalizer(IEnumerable<SymbolIdentity> oldSymbols, IEnumerable<SymbolIdentity> newSymbols)
    {
        oldById = oldSymbols.GroupBy(s => s.Key).ToDictionary(g => g.Key, g => g.First(), StringComparer.Ordinal);
        var newList = newSymbols.GroupBy(s => s.Key).Select(g => g.First()).ToList();
        newKeys = newList.Select(s => s.Key).ToHashSet(StringComparer.Ordinal);
        newOnlyBySignature = newList.Where(s => !oldById.ContainsKey(s.Key)).ToLookup(s => (s.Kind, s.Container, s.Name, s.Ordinal));
    }

    public string Canonical(string oldKey)
    {
        if (newKeys.Contains(oldKey) || !oldById.TryGetValue(oldKey, out var identity))
        {
            return oldKey;
        }

        if (memo.TryGetValue(oldKey, out var cached))
        {
            return cached;
        }

        memo[oldKey] = oldKey;
        var container = identity.Container is null ? null : Canonical(identity.Container);
        var signature = (identity.Kind, container, identity.Name, identity.Ordinal);
        var candidates = newOnlyBySignature[signature].ToList();
        var oldPeers = oldById.Values.Count(o =>
            !newKeys.Contains(o.Key) && o.Kind == identity.Kind && o.Name == identity.Name && o.Ordinal == identity.Ordinal &&
            (o.Container is null ? null : Canonical(o.Container)) == container);
        var result = candidates.Count == 1 && oldPeers == 1 ? candidates[0].Key : oldKey;
        memo[oldKey] = result;
        return result;
    }
}
