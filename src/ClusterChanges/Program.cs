/*
 * Decision rationale: Command-line entry point of cluster-changes
 *
 * What: Parses arguments, runs the pipeline and writes the JSON report to stdout or --output; progress goes to stderr.
 *
 * Why: The VS Code extension (and scripts) consume the tool as `cluster-changes --repo . --base <sha> --head <sha>`.
 *
 * Decision: A small hand-written parser; System.CommandLine was rejected to avoid a preview dependency for a
 *   dozen flags.
 *
 * Consequences:
 *   - Exit codes: 0 success, 1 usage error, 2 runtime failure (message on stderr).
 */
using System.Text.Encodings.Web;
using System.Text.Json;
using ClusterChanges.Cli;
using ClusterChanges.CSharp;
using ClusterChanges.TypeScript;

const string Usage = """
    Usage: cluster-changes --base <rev> [--head <rev>] [options]

    Splits the changes between merge-base(base, head) and head into review steps using the
    ClusterChanges algorithm (Barnett et al., ICSE 2015) for C# and TypeScript.

    Options:
      --repo <path>                 Repository (default: current directory)
      --base <rev>                  Target branch or commit the PR is compared with (required)
      --head <rev>                  PR branch or commit (default: HEAD)
      --no-merge-base               Diff against --base itself instead of merge-base(base, head)
      --after-only                  Strict paper mode: defs/uses from the new version only
      --compilation <mode>          C# binding: synthetic (default, no restore) | msbuild
      --solution <path>             Solution/project for --compilation msbuild (repo-relative)
      --no-restore                  Skip `dotnet restore` in msbuild mode
      --languages <list>            Comma-separated: csharp,typescript (default: both)
      --exclude <glob>              Extra exclude pattern (repeatable)
      --no-default-excludes         Do not exclude generated code (*.g.cs, Migrations, ...)
      --exclude-tests               Drop test files (*Tests.cs, tests/, *.spec.ts, ...) from steps and analysis
      --group-non-code-by-file      Extension: merge hunks of non-code files per file
      --no-layers                   Do not add def-use reading layers inside steps
      --output <file>               Write JSON to a file instead of stdout
      --verbose                     Include defs/uses of every hunk in the JSON
      --keep-worktrees              Do not delete the temporary worktrees
      --node <path>                 Node.js executable for the TypeScript analyzer
      -h, --help                    Show this help
    """;

try
{
    var parsed = Parse(args);
    if (parsed is null)
    {
        Console.Out.WriteLine(Usage);
        return 0;
    }

    var (options, output) = parsed.Value;
    var report = await ClusterChangesRunner.RunAsync(options, message => Console.Error.WriteLine($"[cluster-changes] {message}"));
    var json = JsonSerializer.Serialize(report, new JsonSerializerOptions
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    });
    if (output is null)
    {
        Console.Out.WriteLine(json);
    }
    else
    {
        await File.WriteAllTextAsync(output, json);
        Console.Error.WriteLine($"[cluster-changes] Wrote {report.Summary.Steps} step(s) to {output}");
    }

    return 0;
}
catch (UsageException ex)
{
    Console.Error.WriteLine(ex.Message);
    Console.Error.WriteLine();
    Console.Error.WriteLine(Usage);
    return 1;
}
catch (Exception ex)
{
    Console.Error.WriteLine($"cluster-changes: {ex.Message}");
    return 2;
}

static (RunOptions Options, string? Output)? Parse(string[] args)
{
    string repo = ".";
    string? baseRev = null;
    var head = "HEAD";
    var useMergeBase = true;
    var afterOnly = false;
    var compilation = CompilationMode.Synthetic;
    string? solution = null;
    var restore = true;
    var languages = new HashSet<string> { CSharpAnalyzer.Language, TypeScriptAnalyzer.Language };
    var extraExcludes = new List<string>();
    var defaultExcludes = true;
    var groupNonCode = false;
    var layers = true;
    var excludeTests = false;
    string? output = null;
    var verbose = false;
    var keep = false;
    string? node = null;

    for (var i = 0; i < args.Length; i++)
    {
        var arg = args[i];
        string Value() => i + 1 < args.Length ? args[++i] : throw new UsageException($"Missing value for {arg}.");
        switch (arg)
        {
            case "-h" or "--help":
                return null;
            case "--repo": repo = Value(); break;
            case "--base": baseRev = Value(); break;
            case "--head": head = Value(); break;
            case "--no-merge-base": useMergeBase = false; break;
            case "--after-only": afterOnly = true; break;
            case "--compilation":
                compilation = Value().ToLowerInvariant() switch
                {
                    "synthetic" => CompilationMode.Synthetic,
                    "msbuild" => CompilationMode.MsBuild,
                    var other => throw new UsageException($"Unknown compilation mode '{other}'."),
                };
                break;
            case "--solution": solution = Value(); break;
            case "--no-restore": restore = false; break;
            case "--languages":
                languages = Value().Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                    .Select(l => l.ToLowerInvariant() switch
                    {
                        "cs" or "csharp" or "c#" => CSharpAnalyzer.Language,
                        "ts" or "typescript" or "angular" => TypeScriptAnalyzer.Language,
                        var other => throw new UsageException($"Unknown language '{other}'."),
                    })
                    .ToHashSet();
                break;
            case "--exclude": extraExcludes.Add(Value()); break;
            case "--no-default-excludes": defaultExcludes = false; break;
            case "--group-non-code-by-file": groupNonCode = true; break;
            case "--no-layers": layers = false; break;
            case "--exclude-tests": excludeTests = true; break;
            case "--output": output = Value(); break;
            case "--verbose": verbose = true; break;
            case "--keep-worktrees": keep = true; break;
            case "--node": node = Value(); break;
            default: throw new UsageException($"Unknown argument '{arg}'.");
        }
    }

    if (baseRev is null)
    {
        throw new UsageException("--base is required.");
    }

    if (compilation == CompilationMode.MsBuild && solution is null)
    {
        throw new UsageException("--solution is required with --compilation msbuild.");
    }

    return (new RunOptions
    {
        Repo = repo,
        Base = baseRev,
        Head = head,
        UseMergeBase = useMergeBase,
        AfterOnly = afterOnly,
        Compilation = compilation,
        Solution = solution,
        Restore = restore,
        Languages = languages,
        Excludes = (defaultExcludes ? PathFilter.DefaultExcludes : []).Concat(extraExcludes).ToList(),
        GroupNonCodeByFile = groupNonCode,
        Layers = layers,
        ExcludeTests = excludeTests,
        Verbose = verbose,
        KeepWorktrees = keep,
        NodePath = node,
    }, output);
}

internal sealed class UsageException(string message) : Exception(message);
