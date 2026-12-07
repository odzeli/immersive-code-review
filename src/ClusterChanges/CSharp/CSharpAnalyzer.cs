/*
 * Decision rationale: Per-line ClusterChanges facts for C# via Roslyn
 *
 * What: For every changed line of every changed .cs file (old and new side) computes the container
 *   (innermost type or method/property), the enclosing method, the definitions whose span intersects the line
 *   and the uses on the line that resolve to definitions in the changeset (set D).
 *
 * Why: These are exactly the inputs of the paper's relations (III-B): defs(f), uses(f) with Def(u) ∈ D, and
 *   SameEnclosingMethod. D is "definitions that occur anywhere in the files that were modified".
 *
 * Decision: Definition spans are whole declarations (so editing a method body changes that method's definition,
 *   as the paper's "definition changed in two non-contiguous regions" implies), extended up to directly attached
 *   comments / XML docs. Uses are every name occurrence
 *   Roslyn binds (like FindReferences), plus constructor calls, constructor initializers and indexers. Only an
 *   unambiguous binding (Symbol or a single candidate) counts, to avoid inventing relations. Old-side symbols are
 *   compared through KeyCanonicalizer.
 *
 * Consequences:
 *   - Every line also reports Trivia (no code token on it: blank, comment, XML doc) and Import (using / extern
 *     alias directive); the core uses them only to mark weak relations, never to change the partition.
 *   - Parameters, namespaces, lambdas and anonymous/tuple members are not definitions (not in the paper's list).
 *   - Record positional parameters are treated as the property definitions they generate.
 *   - Interface/override links are not added (the paper lists them as missed relations).
 */
using ClusterChanges.Model;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

namespace ClusterChanges.CSharp;

public sealed class CSharpAnalyzer(ICompilationProvider provider)
{
    public const string Language = "csharp";

    public static bool Handles(string path) => path.EndsWith(".cs", StringComparison.OrdinalIgnoreCase);

    public async Task<AnalysisResult> AnalyzeAsync(AnalysisRequest request, CancellationToken cancellationToken = default)
    {
        var diagnostics = new List<string>();
        var oldModels = await provider.LoadAsync(request.OldRoot, request.ChangedOldPaths, request.RepoRoot, diagnostics, cancellationToken);
        var newModels = await provider.LoadAsync(request.NewRoot, request.ChangedNewPaths, request.RepoRoot, diagnostics, cancellationToken);

        var oldSide = new Side(oldModels);
        var newSide = new Side(newModels);
        var canonicalizer = new KeyCanonicalizer(oldSide.Identities(), newSide.Identities());
        oldSide.KeyMap = canonicalizer.Canonical;
        newSide.KeyMap = static k => k;

        var files = new List<FileFacts>();
        foreach (var file in request.Files)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var oldFacts = file.OldPath is not null ? oldSide.Facts(file.OldPath, file.OldLines) : [];
            var newFacts = file.NewPath is not null ? newSide.Facts(file.NewPath, file.NewLines) : [];
            files.Add(new FileFacts(file.OldPath, file.NewPath, oldFacts, newFacts));
        }

        return new AnalysisResult(files, diagnostics);
    }

    private sealed record Decl(ISymbol Symbol, TextSpan Span, SymbolIdentity Identity);

    private sealed record Container(TextSpan Span, string RawKey, string Kind);

    private sealed class Side
    {
        private readonly IReadOnlyDictionary<string, SemanticModel> models;
        private readonly HashSet<string> changedFullPaths;
        private readonly LocalOrdinals ordinals = new();
        private readonly Dictionary<string, (List<Decl> Decls, List<Container> Containers)> perFile = new(PathKeys.Comparer);

        public Side(IReadOnlyDictionary<string, SemanticModel> models)
        {
            this.models = models;
            changedFullPaths = models.Values.Select(m => PathKeys.Full(m.SyntaxTree.FilePath)).ToHashSet(PathKeys.Comparer);
            foreach (var (rel, model) in models)
            {
                perFile[rel] = Index(model);
            }
        }

        public Func<string, string> KeyMap { get; set; } = static k => k;

        public IEnumerable<SymbolIdentity> Identities() => perFile.Values.SelectMany(f => f.Decls).Select(d => d.Identity);

        public IReadOnlyList<LineFacts> Facts(string relPath, IReadOnlyList<int> lines)
        {
            if (lines.Count == 0 || !models.TryGetValue(relPath, out var model))
            {
                return [];
            }

            var (decls, containers) = perFile[relPath];
            var text = model.SyntaxTree.GetText();
            var root = model.SyntaxTree.GetRoot();
            var wanted = lines.Where(l => l >= 1 && l <= text.Lines.Count).ToHashSet();
            if (wanted.Count == 0)
            {
                return [];
            }

            var usesByLine = CollectUses(model, root, text, wanted);
            var result = new List<LineFacts>(wanted.Count);
            foreach (var line in wanted.Order())
            {
                var probe = LineProbe.For(text, line);
                var inside = containers.Where(c => probe.Intersects(c.Span)).OrderBy(c => c.Span.Length).ToList();
                var container = inside.FirstOrDefault();
                var method = inside.FirstOrDefault(c => c.Kind == ContainerKinds.Method);
                var defs = decls.Where(d => probe.Intersects(d.Span)).Select(d => KeyMap(d.Identity.Key)).Distinct().ToList();
                var uses = usesByLine.TryGetValue(line, out var u) ? u.ToList() : [];
                var content = TextSpan.FromBounds(probe.Start, probe.End);
                var trivia = probe.IsPoint || !root.DescendantTokens(content).Any(t => !t.IsKind(SyntaxKind.EndOfFileToken) && t.Span.OverlapsWith(content));
                var isImport = !probe.IsPoint && root.DescendantNodes(content)
                    .Any(n => n is UsingDirectiveSyntax or ExternAliasDirectiveSyntax && n.Span.OverlapsWith(content));
                result.Add(new LineFacts(
                    line,
                    container is null ? null : KeyMap(container.RawKey),
                    container?.Kind ?? ContainerKinds.File,
                    method is null ? null : KeyMap(method.RawKey),
                    defs,
                    uses,
                    probe.IsPoint,
                    trivia,
                    isImport));
            }

            return result;
        }

        private (List<Decl>, List<Container>) Index(SemanticModel model)
        {
            var decls = new List<Decl>();
            var containers = new List<Container>();
            foreach (var node in model.SyntaxTree.GetRoot().DescendantNodes())
            {
                foreach (var (symbol, span) in Declarations(model, node))
                {
                    var normalized = SymbolKeys.Normalize(symbol);
                    if (normalized is null || !SymbolKeys.IsDefinitionKind(normalized))
                    {
                        continue;
                    }

                    var identity = SymbolKeys.Identify(normalized, ordinals);
                    if (identity is not null)
                    {
                        decls.Add(new Decl(normalized, span, identity));
                    }
                }

                var kind = node switch
                {
                    BaseTypeDeclarationSyntax or DelegateDeclarationSyntax => ContainerKinds.Type,
                    BaseMethodDeclarationSyntax or BasePropertyDeclarationSyntax => ContainerKinds.Method,
                    _ => null,
                };
                if (kind is not null && SymbolKeys.Normalize(model.GetDeclaredSymbol(node)) is { } declared &&
                    SymbolKeys.Identify(declared, ordinals) is { } containerIdentity)
                {
                    containers.Add(new Container(WithLeadingComments(node), containerIdentity.Key, kind));
                }
            }

            return (decls, containers);
        }

        /// <summary>
        /// A member's definition includes the comments / XML documentation directly attached to it, so documenting
        /// a member is a change of that member rather than a separate region between members.
        /// </summary>
        private static TextSpan WithLeadingComments(SyntaxNode node)
        {
            foreach (var trivia in node.GetLeadingTrivia())
            {
                if (trivia.IsKind(SyntaxKind.SingleLineCommentTrivia) || trivia.IsKind(SyntaxKind.MultiLineCommentTrivia) ||
                    trivia.IsKind(SyntaxKind.SingleLineDocumentationCommentTrivia) || trivia.IsKind(SyntaxKind.MultiLineDocumentationCommentTrivia))
                {
                    return TextSpan.FromBounds(trivia.SpanStart, node.Span.End);
                }
            }

            return node.Span;
        }

        private static IEnumerable<(ISymbol? Symbol, TextSpan Span)> Declarations(SemanticModel model, SyntaxNode node)
        {
            switch (node)
            {
                case BaseTypeDeclarationSyntax or DelegateDeclarationSyntax or BaseMethodDeclarationSyntax or BasePropertyDeclarationSyntax
                    or EnumMemberDeclarationSyntax or LocalFunctionStatementSyntax:
                    yield return (model.GetDeclaredSymbol(node), WithLeadingComments(node));
                    break;
                case SingleVariableDesignationSyntax or CatchDeclarationSyntax:
                    yield return (model.GetDeclaredSymbol(node), node.Span);
                    break;
                case BaseFieldDeclarationSyntax field:
                    foreach (var v in field.Declaration.Variables)
                    {
                        yield return (model.GetDeclaredSymbol(v), WithLeadingComments(field));
                    }

                    break;
                case LocalDeclarationStatementSyntax local:
                    foreach (var v in local.Declaration.Variables)
                    {
                        yield return (model.GetDeclaredSymbol(v), local.Span);
                    }

                    break;
                case VariableDeclaratorSyntax v when v.Parent?.Parent is not BaseFieldDeclarationSyntax and not LocalDeclarationStatementSyntax:
                    yield return (model.GetDeclaredSymbol(v), v.Span);
                    break;
                case ForEachStatementSyntax forEach:
                    yield return (model.GetDeclaredSymbol(forEach), TextSpan.FromBounds(forEach.ForEachKeyword.SpanStart, forEach.CloseParenToken.Span.End));
                    break;
                case ParameterSyntax { Parent.Parent: TypeDeclarationSyntax owner } parameter:
                    // Positional record / primary constructor parameters generate properties in records.
                    if (model.GetDeclaredSymbol(owner) is INamedTypeSymbol type &&
                        type.GetMembers(parameter.Identifier.ValueText).OfType<IPropertySymbol>().FirstOrDefault() is { } property)
                    {
                        yield return (property, parameter.Span);
                    }

                    break;
            }
        }

        private Dictionary<int, HashSet<string>> CollectUses(SemanticModel model, SyntaxNode root, SourceText text, HashSet<int> wanted)
        {
            var result = new Dictionary<int, HashSet<string>>();
            var first = text.Lines[wanted.Min() - 1].Start;
            var last = text.Lines[wanted.Max() - 1].End;
            foreach (var node in root.DescendantNodes(TextSpan.FromBounds(first, last)))
            {
                var (target, span) = node switch
                {
                    IdentifierNameSyntax { IsVar: false } id => (node, id.Span),
                    GenericNameSyntax g => (node, g.Identifier.Span),
                    ObjectCreationExpressionSyntax o => (node, o.NewKeyword.Span),
                    ImplicitObjectCreationExpressionSyntax io => (node, io.NewKeyword.Span),
                    ConstructorInitializerSyntax ci => (node, ci.ThisOrBaseKeyword.Span),
                    PrimaryConstructorBaseTypeSyntax pb => (node, pb.ArgumentList.OpenParenToken.Span),
                    ElementAccessExpressionSyntax ea => (node, ea.ArgumentList.OpenBracketToken.Span),
                    _ => ((SyntaxNode?)null, default(TextSpan)),
                };
                if (target is null || span.IsEmpty)
                {
                    continue;
                }

                var line = text.Lines.GetLineFromPosition(span.Start).LineNumber + 1;
                if (!wanted.Contains(line) || !LineProbe.For(text, line).Intersects(span))
                {
                    continue;
                }

                var key = UseKey(model, target);
                if (key is null)
                {
                    continue;
                }

                if (!result.TryGetValue(line, out var set))
                {
                    set = new HashSet<string>(StringComparer.Ordinal);
                    result[line] = set;
                }

                set.Add(key);
            }

            return result;
        }

        private string? UseKey(SemanticModel model, SyntaxNode node)
        {
            SymbolInfo info;
            try
            {
                info = model.GetSymbolInfo(node);
            }
            catch (Exception)
            {
                return null;
            }

            var symbol = SymbolKeys.Normalize(info.Symbol ?? (info.CandidateSymbols.Length == 1 ? info.CandidateSymbols[0] : null));
            if (symbol is null || !SymbolKeys.IsDefinitionKind(symbol) || !IsInChangeset(symbol))
            {
                return null;
            }

            var identity = SymbolKeys.Identify(symbol, ordinals);
            return identity is null ? null : KeyMap(identity.Key);
        }

        /// <summary>Def(u) ∈ D: the definition is located in a file modified by the changeset.</summary>
        private bool IsInChangeset(ISymbol symbol) =>
            symbol.Locations.Any(l => l.IsInSource && l.SourceTree is not null && changedFullPaths.Contains(PathKeys.Full(l.SourceTree.FilePath)));
    }
}

/// <summary>
/// The character span of a whole changed line, used for span intersection. Blank lines are a point that
/// intersects a node only when strictly inside it.
/// </summary>
internal readonly record struct LineProbe(int Start, int End, bool IsPoint)
{
    public static LineProbe For(SourceText text, int line)
    {
        var l = text.Lines[line - 1];
        var start = l.Start;
        var end = l.End;
        while (start < end && char.IsWhiteSpace(text[start]))
        {
            start++;
        }

        while (end > start && char.IsWhiteSpace(text[end - 1]))
        {
            end--;
        }

        return start == end ? new LineProbe(l.Start, l.Start, true) : new LineProbe(start, end, false);
    }

    public bool Intersects(TextSpan span) =>
        IsPoint ? span.Start < Start && Start < span.End : span.Start < End && Start < span.End;
}
