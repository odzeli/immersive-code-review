/*
 * Decision rationale: End-to-end pipeline of the cluster-changes tool
 *
 * What: merge-base → `git diff --unified=0 -M` → worktrees → per-language analyzers → diff-regions →
 *   ClusterChanges partitioning → Report.
 *
 * Why: Keeps Program.cs to argument parsing and lets tests run the whole pipeline in-process.
 *
 * Decision: The definition set D of a language is every non-binary file of that language in the changeset
 *   (including excluded generated files, which are still "modified files"); only non-excluded files produce
 *   regions. With --exclude-tests, test files are removed before that, so they are not in D either and cannot
 *   relate production regions to each other. Files without hunks (binary, pure rename, mode change) are listed
 *   separately instead of becoming steps, because they have no diff-region.
 *
 * Consequences:
 *   - Worktrees are created only when at least one analyzable file changed.
 *   - Any analyzer failure degrades to fact-less regions plus a diagnostic, never to a crash.
 *   - Layers (reading order inside a step) are computed after partitioning and never change it.
 */
using ClusterChanges.Core;
using ClusterChanges.CSharp;
using ClusterChanges.Git;
using ClusterChanges.Model;
using ClusterChanges.Output;
using ClusterChanges.TypeScript;

namespace ClusterChanges.Cli;

public enum CompilationMode
{
    Synthetic,
    MsBuild,
}

public sealed record RunOptions
{
    public required string Repo { get; init; }

    public required string Base { get; init; }

    public required string Head { get; init; }

    public bool UseMergeBase { get; init; } = true;

    public bool AfterOnly { get; init; }

    public CompilationMode Compilation { get; init; } = CompilationMode.Synthetic;

    public string? Solution { get; init; }

    public bool Restore { get; init; } = true;

    public IReadOnlyList<string> Excludes { get; init; } = PathFilter.DefaultExcludes;

    public bool GroupNonCodeByFile { get; init; }

    /// <summary>Drop test files (see PathFilter.TestPatterns) from steps and from analysis.</summary>
    public bool ExcludeTests { get; init; }

    /// <summary>Extension: order the files of each step into def-use layers (reading order).</summary>
    public bool Layers { get; init; } = true;

    public IReadOnlySet<string> Languages { get; init; } = new HashSet<string> { CSharpAnalyzer.Language, TypeScriptAnalyzer.Language };

    public bool KeepWorktrees { get; init; }

    public string? NodePath { get; init; }

    public string? TsAnalyzerBundle { get; init; }

    public bool Verbose { get; init; }
}

public static class ClusterChangesRunner
{
    public const string OtherLanguage = "other";

    public static string ToolVersion =>
        typeof(ClusterChangesRunner).Assembly.GetName().Version?.ToString(3) ?? "0.0.0";

    public static async Task<Report> RunAsync(RunOptions options, Action<string>? log = null, CancellationToken cancellationToken = default)
    {
        log ??= _ => { };
        var repo = new GitRunner(Path.GetFullPath(options.Repo));
        var top = repo.TopLevel();
        var git = new GitRunner(Path.GetFullPath(top));

        var headCommit = git.ResolveCommit(options.Head);
        var inputBase = git.ResolveCommit(options.Base);
        var baseCommit = options.UseMergeBase ? git.MergeBase(inputBase, headCommit) : inputBase;
        log($"Diff {Short(baseCommit)}..{Short(headCommit)}");

        var patch = git.Run("diff", "--unified=0", "-M", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", baseCommit, headCommit);
        var filter = new PathFilter(options.Excludes);
        var testFilter = options.ExcludeTests ? PathFilter.ForTests() : new PathFilter([]);
        var diagnostics = new List<string>();

        var excluded = new List<ExcludedFile>();
        var unclustered = new List<UnclusteredFile>();
        var included = new List<FileChange>();

        // Tests are dropped before anything else, so they are neither steps nor part of the definition set D.
        var files = new List<FileChange>();
        foreach (var file in DiffParser.Parse(patch))
        {
            var testPattern = testFilter.Match(file.NewPath) ?? testFilter.Match(file.OldPath);
            if (testPattern is null)
            {
                files.Add(file);
            }
            else
            {
                excluded.Add(new ExcludedFile(file.DisplayPath, $"test: {testPattern}", file.Hunks.Count));
            }
        }

        foreach (var file in files)
        {
            var pattern = filter.Match(file.NewPath) ?? filter.Match(file.OldPath);
            if (pattern is not null)
            {
                excluded.Add(new ExcludedFile(file.DisplayPath, pattern, file.Hunks.Count));
            }
            else if (file.Hunks.Count == 0)
            {
                var reason = file.IsBinary ? "binary" : file.Kind is FileChangeKind.Renamed or FileChangeKind.Copied ? "rename-only" : "no-text-change";
                unclustered.Add(new UnclusteredFile(file.DisplayPath, file.OldPath != file.NewPath ? file.OldPath : null, file.Kind.ToString().ToLowerInvariant(), reason));
            }
            else
            {
                included.Add(file);
            }
        }

        var factsByFile = new Dictionary<FileChange, FileFacts>();
        var analyzable = included.Where(f => LanguageOf(f, options) != OtherLanguage).ToList();
        if (analyzable.Count > 0)
        {
            log("Creating worktrees");
            using var worktrees = Worktrees.Create(git, baseCommit, headCommit, options.KeepWorktrees);
            if (options.KeepWorktrees)
            {
                log($"Worktrees kept at {worktrees.Root}");
            }

            foreach (var language in options.Languages)
            {
                var languageFiles = analyzable.Where(f => LanguageOf(f, options) == language).ToList();
                if (languageFiles.Count == 0)
                {
                    continue;
                }

                var inChangeset = files.Where(f => !f.IsBinary && LanguageOf(f, options) == language).ToList();
                var request = new AnalysisRequest(
                    worktrees.OldRoot,
                    worktrees.NewRoot,
                    top,
                    languageFiles.Select(f => new FileRequest(
                        f.OldPath,
                        f.NewPath,
                        f.Hunks.SelectMany(h => h.OldLines).ToList(),
                        f.Hunks.SelectMany(h => h.NewLines).ToList())).ToList(),
                    inChangeset.Where(f => f.OldPath is not null).Select(f => f.OldPath!).Distinct().ToList(),
                    inChangeset.Where(f => f.NewPath is not null).Select(f => f.NewPath!).Distinct().ToList());

                log($"Analyzing {languageFiles.Count} {language} file(s)");
                var result = language == CSharpAnalyzer.Language
                    ? await new CSharpAnalyzer(CreateProvider(options)).AnalyzeAsync(request, cancellationToken)
                    : await new TypeScriptAnalyzer(options.NodePath, options.TsAnalyzerBundle).AnalyzeAsync(request, cancellationToken);
                diagnostics.AddRange(result.Diagnostics);
                foreach (var file in languageFiles)
                {
                    var facts = result.Files.FirstOrDefault(r => r.OldPath == file.OldPath && r.NewPath == file.NewPath);
                    if (facts is not null)
                    {
                        factsByFile[file] = facts;
                    }
                }
            }
        }

        var regions = new List<DiffRegion>();
        var nextId = 0;
        foreach (var file in included)
        {
            var language = LanguageOf(file, options);
            var facts = factsByFile.GetValueOrDefault(file);
            var analyzed = language != OtherLanguage;
            var oldFacts = analyzed ? (facts?.Old ?? []).ToDictionary(f => f.Line) : null;
            var newFacts = analyzed ? (facts?.New ?? []).ToDictionary(f => f.Line) : null;
            foreach (var hunk in file.Hunks)
            {
                regions.AddRange(RegionBuilder.Build(file, hunk, language, oldFacts, newFacts, options.AfterOnly, () => $"r{++nextId}"));
            }
        }

        log($"Partitioning {regions.Count} region(s)");
        var steps = ClusterChangesAlgorithm.Partition(regions, new PartitionOptions(options.GroupNonCodeByFile));

        return new Report
        {
            Version = ToolVersion,
            Repo = top,
            Base = options.Base,
            Head = options.Head,
            BaseCommit = baseCommit,
            HeadCommit = headCommit,
            Options = new ReportOptions(
                options.UseMergeBase,
                options.AfterOnly,
                options.Compilation.ToString().ToLowerInvariant(),
                options.GroupNonCodeByFile,
                options.Layers,
                options.ExcludeTests,
                options.Languages.Order().ToList(),
                options.Excludes),
            Summary = new ReportSummary(
                included.Count,
                included.Sum(f => f.Hunks.Count),
                regions.Count,
                steps.Count,
                steps.Count(s => !s.Trivial),
                steps.Count(s => s.Trivial)),
            Steps = steps.Select(s => ToReport(s, options.Verbose, options.Layers)).ToList(),
            Excluded = excluded,
            Unclustered = unclustered,
            Diagnostics = diagnostics,
        };
    }

    public static string LanguageOf(FileChange file, RunOptions options)
    {
        var path = file.DisplayPath;
        if (CSharpAnalyzer.Handles(path) && options.Languages.Contains(CSharpAnalyzer.Language))
        {
            return CSharpAnalyzer.Language;
        }

        if (TypeScriptAnalyzer.Handles(path) && options.Languages.Contains(TypeScriptAnalyzer.Language))
        {
            return TypeScriptAnalyzer.Language;
        }

        return OtherLanguage;
    }

    private static ICompilationProvider CreateProvider(RunOptions options) => options.Compilation switch
    {
        CompilationMode.MsBuild => new MsBuildCompilationProvider(
            options.Solution ?? throw new ArgumentException("--solution is required with --compilation msbuild."),
            options.Restore),
        _ => new SyntheticCompilationProvider(),
    };

    private static ReportStep ToReport(Step step, bool verbose, bool layers)
    {
        var computed = layers ? StepLayering.Compute(step) : [];
        return new ReportStep(
            step.Id,
            step.Trivial,
            step.Kind,
            step.Regions.Select(r => r.Language).Distinct().Order().ToList(),
            step.Regions.Select(r => new ReportHunk
            {
                Id = r.Id,
                File = r.File.DisplayPath,
                OldFile = r.File.OldPath is not null && r.File.OldPath != r.File.NewPath ? r.File.OldPath : null,
                Language = r.Language,
                GitHunk = r.HunkIndex,
                OldRange = new ReportRange(r.OldRange.Start, r.OldRange.Count),
                NewRange = new ReportRange(r.NewRange.Start, r.NewRange.Count),
                ContainerKind = r.IsNonCode ? "none" : r.ContainerKind,
                Container = r.Container,
                EnclosingMethod = r.EnclosingMethod,
                TriviaOnly = r.TriviaOnly,
                Defs = verbose ? r.Defs.Order(StringComparer.Ordinal).ToList() : null,
                Uses = verbose ? r.Uses.Order(StringComparer.Ordinal).ToList() : null,
                ImportOnlyUses = verbose && r.ImportOnlyUses.Count > 0 ? r.ImportOnlyUses.Order(StringComparer.Ordinal).ToList() : null,
            }).ToList(),
            step.Relations.Select(rel => new ReportRelation(
                rel.Rule, rel.Symbol, rel.Regions, rel.DefinedIn, rel.UsedIn, rel.Strength, rel.ImportOnlyUses, rel.TriviaDefinitions)).ToList(),
            computed.Count == 0
                ? null
                : computed.Select(l => new ReportLayer(
                    l.Index,
                    l.Units.Select(u => new ReportLayerUnit(
                        u.Files,
                        u.Regions,
                        u.DependsOn.Select(d => new ReportDependency(d.File, d.Symbols, d.Strong ? RelationStrength.Strong : RelationStrength.Weak)).ToList())).ToList())).ToList());
    }

    private static string Short(string sha) => sha.Length > 10 ? sha[..10] : sha;
}
