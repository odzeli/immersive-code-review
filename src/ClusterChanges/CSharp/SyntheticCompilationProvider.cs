/*
 * Decision rationale: Synthetic per-project compilations (default C# mode)
 *
 * What: Builds a Roslyn CSharpCompilation for every .csproj that owns a changed file, with all .cs files of
 *   that project, compilation references for its ProjectReferences, the shared frameworks of the running
 *   .NET, and NuGet assemblies when they can be located.
 *
 * Why: The paper builds "a synthetic project comprising the after-files ... and the basic .NET assembly
 *   references" and binds best-effort. MSBuildWorkspace needs a successful `dotnet restore` of both
 *   versions and is slow on large solutions.
 *
 * Decision: Superset of the paper's synthetic project: whole projects (not just changed files) so uses of
 *   changeset definitions resolve through unchanged code, while Def(u) is still restricted to changed files.
 *   NuGet assemblies come from obj/project.assets.json of the user's repository (if the solution was ever
 *   restored there), else from direct PackageReferences found in the global packages folder.
 *   MSBuild evaluation was rejected for the default path (see MsBuildCompilationProvider).
 *
 * Consequences:
 *   - Conditional compilation, Compile Include/Remove, source generators and transitive packages without
 *     an assets file are not modeled; unresolved bindings only lose relations, they never invent them.
 *   - Implicit global usings are emulated from the SDK name and <Using> items.
 */
using System.Collections.Concurrent;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text.Json;
using System.Xml.Linq;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.Text;

namespace ClusterChanges.CSharp;

public sealed class SyntheticCompilationProvider : ICompilationProvider
{
    private static readonly string[] SkippedDirectories = ["bin", "obj", "node_modules", ".git", ".vs", "packages"];

    private static readonly string[] TfmPreference =
    [
        "net10.0", "net9.0", "net8.0", "net7.0", "net6.0", "net5.0", "netcoreapp3.1", "netcoreapp3.0",
        "netstandard2.1", "netstandard2.0", "netstandard1.6", "netstandard1.3", "netstandard1.0",
    ];

    private static readonly Lazy<IReadOnlyList<MetadataReference>> FrameworkReferences = new(LoadFrameworkReferences);

    private static readonly ConcurrentDictionary<string, MetadataReference?> MetadataCache = new(PathKeys.Comparer);

    private static readonly CSharpParseOptions ParseOptions = new(
        LanguageVersion.Preview,
        DocumentationMode.None,
        SourceCodeKind.Regular,
        ["DEBUG", "TRACE", "NET", "NETCOREAPP", "NET6_0_OR_GREATER", "NET7_0_OR_GREATER", "NET8_0_OR_GREATER", "NET9_0_OR_GREATER", "NET10_0_OR_GREATER"]);

    public Task<IReadOnlyDictionary<string, SemanticModel>> LoadAsync(
        string root,
        IReadOnlyCollection<string> relativePaths,
        string repoRoot,
        IList<string> diagnostics,
        CancellationToken cancellationToken)
    {
        var loader = new Loader(root, repoRoot, diagnostics);
        var result = new Dictionary<string, SemanticModel>(PathKeys.Comparer);
        var loose = new List<string>();
        foreach (var rel in relativePaths)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var full = PathKeys.Combine(root, rel);
            if (!File.Exists(full))
            {
                continue;
            }

            var project = loader.OwningProject(full);
            if (project is null)
            {
                loose.Add(rel);
                continue;
            }

            var compilation = loader.GetCompilation(project);
            var tree = compilation.SyntaxTrees.FirstOrDefault(t => PathKeys.Comparer.Equals(PathKeys.Full(t.FilePath), full));
            if (tree is null)
            {
                diagnostics.Add($"C#: {rel} is not part of {PathKeys.Relative(root, project)}; analyzed as a loose file.");
                loose.Add(rel);
                continue;
            }

            result[rel] = compilation.GetSemanticModel(tree);
        }

        if (loose.Count > 0)
        {
            var trees = loose.Select(rel => Parse(PathKeys.Combine(root, rel))).ToList();
            var compilation = CSharpCompilation.Create("loose", trees, FrameworkReferences.Value, CompilationOptions());
            for (var i = 0; i < loose.Count; i++)
            {
                result[loose[i]] = compilation.GetSemanticModel(trees[i]);
            }
        }

        return Task.FromResult<IReadOnlyDictionary<string, SemanticModel>>(result);
    }

    private static CSharpCompilationOptions CompilationOptions() =>
        new(OutputKind.DynamicallyLinkedLibrary, allowUnsafe: true, nullableContextOptions: NullableContextOptions.Enable);

    private static SyntaxTree Parse(string fullPath)
    {
        using var stream = File.OpenRead(fullPath);
        var text = SourceText.From(stream);
        return CSharpSyntaxTree.ParseText(text, ParseOptions, fullPath);
    }

    private static IReadOnlyList<MetadataReference> LoadFrameworkReferences()
    {
        var runtimeDir = Path.GetDirectoryName(typeof(object).Assembly.Location)!;
        var dirs = new List<string> { runtimeDir };
        var sharedRoot = Path.GetDirectoryName(Path.GetDirectoryName(runtimeDir));
        if (sharedRoot is not null)
        {
            var version = Path.GetFileName(runtimeDir);
            foreach (var framework in new[] { "Microsoft.AspNetCore.App" })
            {
                var candidates = Path.Combine(sharedRoot, framework);
                if (!Directory.Exists(candidates))
                {
                    continue;
                }

                var exact = Path.Combine(candidates, version);
                dirs.Add(Directory.Exists(exact)
                    ? exact
                    : Directory.GetDirectories(candidates).OrderByDescending(d => Version.TryParse(Path.GetFileName(d).Split('-')[0], out var v) ? v : new Version()).First());
            }
        }

        return dirs
            .SelectMany(d => Directory.EnumerateFiles(d, "*.dll"))
            .GroupBy(Path.GetFileName, StringComparer.OrdinalIgnoreCase)
            .Select(g => TryReference(g.First()))
            .OfType<MetadataReference>()
            .ToList();
    }

    private static MetadataReference? TryReference(string path) =>
        MetadataCache.GetOrAdd(path, static p =>
        {
            try
            {
                using (var stream = File.OpenRead(p))
                using (var pe = new PEReader(stream))
                {
                    if (!pe.HasMetadata || !pe.GetMetadataReader().IsAssembly)
                    {
                        return null;
                    }
                }

                return MetadataReference.CreateFromFile(p);
            }
            catch (Exception)
            {
                return null;
            }
        });

    private sealed class Loader(string root, string repoRoot, IList<string> diagnostics)
    {
        private readonly Dictionary<string, string> projectByDir = DiscoverProjects(root);
        private readonly Dictionary<string, CSharpCompilation> compilations = new(PathKeys.Comparer);
        private readonly HashSet<string> building = new(PathKeys.Comparer);

        public string? OwningProject(string fullFile)
        {
            var dir = Path.GetDirectoryName(fullFile);
            var rootFull = PathKeys.Full(root);
            while (dir is not null)
            {
                var key = PathKeys.Full(dir);
                if (projectByDir.TryGetValue(key, out var project))
                {
                    return project;
                }

                if (PathKeys.Comparer.Equals(key, rootFull))
                {
                    break;
                }

                dir = Path.GetDirectoryName(dir);
            }

            return null;
        }

        public CSharpCompilation GetCompilation(string projectPath)
        {
            if (compilations.TryGetValue(projectPath, out var existing))
            {
                return existing;
            }

            building.Add(projectPath);
            XDocument? xml = null;
            try
            {
                xml = XDocument.Load(projectPath);
            }
            catch (Exception ex)
            {
                diagnostics.Add($"C#: cannot read {PathKeys.Relative(root, projectPath)}: {ex.Message}");
            }

            var projectDir = Path.GetDirectoryName(projectPath)!;
            var trees = EnumerateSources(projectDir).Select(Parse).ToList();
            var globalUsings = GlobalUsings(xml, projectDir);
            if (globalUsings.Count > 0)
            {
                var text = string.Join('\n', globalUsings.Select(u => $"global using {u};"));
                trees.Add(CSharpSyntaxTree.ParseText(text, ParseOptions, Path.Combine(projectDir, "obj", "ClusterChanges.GlobalUsings.g.cs")));
            }

            var references = new List<MetadataReference>(FrameworkReferences.Value);
            references.AddRange(PackageReferences(xml, projectPath));
            foreach (var reference in ProjectReferences(xml, projectDir))
            {
                if (building.Contains(reference) || !File.Exists(reference))
                {
                    continue;
                }

                references.Add(GetCompilation(reference).ToMetadataReference());
            }

            var compilation = CSharpCompilation.Create(
                Path.GetFileNameWithoutExtension(projectPath),
                trees,
                references,
                CompilationOptions());
            compilations[projectPath] = compilation;
            building.Remove(projectPath);
            return compilation;
        }

        private IEnumerable<string> EnumerateSources(string projectDir)
        {
            var stack = new Stack<string>();
            stack.Push(projectDir);
            while (stack.Count > 0)
            {
                var dir = stack.Pop();
                foreach (var file in Directory.EnumerateFiles(dir, "*.cs"))
                {
                    yield return file;
                }

                foreach (var sub in Directory.EnumerateDirectories(dir))
                {
                    var name = Path.GetFileName(sub);
                    if (SkippedDirectories.Contains(name, StringComparer.OrdinalIgnoreCase) || projectByDir.ContainsKey(PathKeys.Full(sub)))
                    {
                        continue;
                    }

                    stack.Push(sub);
                }
            }
        }

        private static Dictionary<string, string> DiscoverProjects(string root)
        {
            var result = new Dictionary<string, string>(PathKeys.Comparer);
            var stack = new Stack<string>();
            stack.Push(root);
            while (stack.Count > 0)
            {
                var dir = stack.Pop();
                var project = Directory.EnumerateFiles(dir, "*.csproj").Order(StringComparer.Ordinal).FirstOrDefault();
                if (project is not null)
                {
                    result[PathKeys.Full(dir)] = PathKeys.Full(project);
                }

                foreach (var sub in Directory.EnumerateDirectories(dir))
                {
                    if (!SkippedDirectories.Contains(Path.GetFileName(sub), StringComparer.OrdinalIgnoreCase))
                    {
                        stack.Push(sub);
                    }
                }
            }

            return result;
        }

        private static IEnumerable<string> ProjectReferences(XDocument? xml, string projectDir) =>
            xml?.Descendants().Where(e => e.Name.LocalName == "ProjectReference")
                .Select(e => (string?)e.Attribute("Include"))
                .OfType<string>()
                .Select(include => PathKeys.Full(Path.Combine(projectDir, include.Replace('\\', Path.DirectorySeparatorChar))))
            ?? [];

        private List<string> GlobalUsings(XDocument? xml, string projectDir)
        {
            var usings = new List<string>();
            var sdk = (string?)xml?.Root?.Attribute("Sdk") ?? string.Empty;
            var implicitUsings = PropertyValue(xml, "ImplicitUsings") ?? InheritedProperty(projectDir, "ImplicitUsings");
            if (implicitUsings is not null && (implicitUsings.Equals("enable", StringComparison.OrdinalIgnoreCase) || implicitUsings.Equals("true", StringComparison.OrdinalIgnoreCase)))
            {
                usings.AddRange(["System", "System.Collections.Generic", "System.IO", "System.Linq", "System.Net.Http", "System.Threading", "System.Threading.Tasks"]);
                if (sdk.Contains("Web", StringComparison.OrdinalIgnoreCase))
                {
                    usings.AddRange([
                        "System.Net.Http.Json", "Microsoft.AspNetCore.Builder", "Microsoft.AspNetCore.Hosting", "Microsoft.AspNetCore.Http",
                        "Microsoft.AspNetCore.Routing", "Microsoft.Extensions.Configuration", "Microsoft.Extensions.DependencyInjection",
                        "Microsoft.Extensions.Hosting", "Microsoft.Extensions.Logging",
                    ]);
                }
                else if (sdk.Contains("Worker", StringComparison.OrdinalIgnoreCase))
                {
                    usings.AddRange([
                        "Microsoft.Extensions.Configuration", "Microsoft.Extensions.DependencyInjection",
                        "Microsoft.Extensions.Hosting", "Microsoft.Extensions.Logging",
                    ]);
                }
            }

            foreach (var item in xml?.Descendants().Where(e => e.Name.LocalName == "Using") ?? [])
            {
                var include = (string?)item.Attribute("Include");
                if (string.IsNullOrWhiteSpace(include))
                {
                    continue;
                }

                var alias = (string?)item.Attribute("Alias");
                var isStatic = string.Equals((string?)item.Attribute("Static"), "true", StringComparison.OrdinalIgnoreCase);
                usings.Add(alias is not null ? $"{alias} = {include}" : isStatic ? $"static {include}" : include);
            }

            return usings.Distinct(StringComparer.Ordinal).ToList();
        }

        private static string? PropertyValue(XDocument? xml, string name) =>
            xml?.Descendants().LastOrDefault(e => e.Name.LocalName == name && e.Parent?.Name.LocalName == "PropertyGroup")?.Value.Trim();

        private string? InheritedProperty(string projectDir, string name)
        {
            foreach (var props in AncestorFiles(projectDir, "Directory.Build.props"))
            {
                try
                {
                    var value = PropertyValue(XDocument.Load(props), name);
                    if (value is not null)
                    {
                        return value;
                    }
                }
                catch (Exception)
                {
                    // Unreadable props files only reduce binding fidelity.
                }
            }

            return null;
        }

        private IEnumerable<string> AncestorFiles(string startDir, string fileName)
        {
            var rootFull = PathKeys.Full(root);
            var dir = startDir;
            while (dir is not null)
            {
                var candidate = Path.Combine(dir, fileName);
                if (File.Exists(candidate))
                {
                    yield return candidate;
                }

                if (PathKeys.Comparer.Equals(PathKeys.Full(dir), rootFull))
                {
                    yield break;
                }

                dir = Path.GetDirectoryName(dir);
            }
        }

        private IEnumerable<MetadataReference> PackageReferences(XDocument? xml, string projectPath)
        {
            var relDir = Path.GetRelativePath(root, Path.GetDirectoryName(projectPath)!);
            foreach (var assets in new[]
                     {
                         Path.Combine(repoRoot, relDir, "obj", "project.assets.json"),
                         Path.Combine(Path.GetDirectoryName(projectPath)!, "obj", "project.assets.json"),
                     })
            {
                if (File.Exists(assets))
                {
                    var fromAssets = FromAssetsFile(assets);
                    if (fromAssets.Count > 0)
                    {
                        return fromAssets;
                    }
                }
            }

            return FromPackageReferences(xml, Path.GetDirectoryName(projectPath)!);
        }

        private List<MetadataReference> FromAssetsFile(string assetsPath)
        {
            var result = new List<MetadataReference>();
            try
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(assetsPath));
                var rootEl = doc.RootElement;
                var folders = rootEl.GetProperty("packageFolders").EnumerateObject().Select(p => p.Name).ToList();
                var libraries = rootEl.GetProperty("libraries");
                var target = rootEl.GetProperty("targets").EnumerateObject().FirstOrDefault(t => !t.Name.Contains('/'));
                if (target.Value.ValueKind != JsonValueKind.Object)
                {
                    return result;
                }

                foreach (var package in target.Value.EnumerateObject())
                {
                    if (!package.Value.TryGetProperty("type", out var type) || type.GetString() != "package" ||
                        !package.Value.TryGetProperty("compile", out var compile) ||
                        !libraries.TryGetProperty(package.Name, out var library) ||
                        !library.TryGetProperty("path", out var libPath))
                    {
                        continue;
                    }

                    foreach (var asset in compile.EnumerateObject())
                    {
                        if (asset.Name.EndsWith("_._", StringComparison.Ordinal))
                        {
                            continue;
                        }

                        foreach (var folder in folders)
                        {
                            var path = Path.Combine(folder, libPath.GetString()!, asset.Name);
                            if (File.Exists(path) && TryReference(path) is { } reference)
                            {
                                result.Add(reference);
                                break;
                            }
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                diagnostics.Add($"C#: cannot read {assetsPath}: {ex.Message}");
            }

            return result;
        }

        private List<MetadataReference> FromPackageReferences(XDocument? xml, string projectDir)
        {
            var result = new List<MetadataReference>();
            var packagesRoot = Environment.GetEnvironmentVariable("NUGET_PACKAGES")
                               ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".nuget", "packages");
            if (xml is null || !Directory.Exists(packagesRoot))
            {
                return result;
            }

            var central = CentralVersions(projectDir);
            foreach (var reference in xml.Descendants().Where(e => e.Name.LocalName == "PackageReference"))
            {
                var id = (string?)reference.Attribute("Include");
                if (string.IsNullOrWhiteSpace(id))
                {
                    continue;
                }

                var version = (string?)reference.Attribute("Version")
                              ?? (string?)reference.Attribute("VersionOverride")
                              ?? reference.Elements().FirstOrDefault(e => e.Name.LocalName == "Version")?.Value
                              ?? central.GetValueOrDefault(id);
                var packageDir = Path.Combine(packagesRoot, id.ToLowerInvariant());
                if (!Directory.Exists(packageDir))
                {
                    continue;
                }

                var versionDir = version is not null && Directory.Exists(Path.Combine(packageDir, version.Trim('[', ']', ' ')))
                    ? Path.Combine(packageDir, version.Trim('[', ']', ' '))
                    : Directory.GetDirectories(packageDir).OrderByDescending(d => d, StringComparer.Ordinal).FirstOrDefault();
                if (versionDir is null)
                {
                    continue;
                }

                foreach (var kind in new[] { "ref", "lib" })
                {
                    var tfmDir = TfmPreference.Select(t => Path.Combine(versionDir, kind, t)).FirstOrDefault(Directory.Exists);
                    if (tfmDir is null)
                    {
                        continue;
                    }

                    result.AddRange(Directory.EnumerateFiles(tfmDir, "*.dll").Select(TryReference).OfType<MetadataReference>());
                    break;
                }
            }

            return result;
        }

        private Dictionary<string, string> CentralVersions(string projectDir)
        {
            var versions = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var props in AncestorFiles(projectDir, "Directory.Packages.props"))
            {
                try
                {
                    foreach (var e in XDocument.Load(props).Descendants().Where(e => e.Name.LocalName == "PackageVersion"))
                    {
                        if ((string?)e.Attribute("Include") is { } id && (string?)e.Attribute("Version") is { } v)
                        {
                            versions.TryAdd(id, v);
                        }
                    }
                }
                catch (Exception)
                {
                    // Unreadable props files only reduce binding fidelity.
                }
            }

            return versions;
        }
    }
}
