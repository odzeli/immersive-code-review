/*
 * Decision rationale: Bridge from the .NET tool to the Node.js TypeScript analyzer
 *
 * What: Serializes an AnalysisRequest to a temp file, runs `node ts-analyzer.js <file>` and deserializes the
 *   AnalysisResult.
 *
 * Why: The TypeScript Compiler API only exists in JavaScript; the clustering core lives in .NET so C# and
 *   TypeScript share one implementation of the paper's relations.
 *
 * Decision: Out-of-process call with a JSON contract identical to the C# analyzer output. Embedding a JS engine
 *   in .NET was rejected (typescript.js is large and needs Node's fs/path).
 *
 * Consequences:
 *   - Requires Node.js 18+ on PATH (or --node). If it is missing, TypeScript hunks become fact-less regions and a
 *     diagnostic explains why.
 *   - The bundle path can be overridden with CLUSTER_CHANGES_TS_ANALYZER.
 */
using System.Diagnostics;
using System.Text.Json;
using ClusterChanges.Model;

namespace ClusterChanges.TypeScript;

public sealed class TypeScriptAnalyzer(string? nodePath = null, string? bundlePath = null)
{
    public const string Language = "typescript";

    public static bool Handles(string path) =>
        path.EndsWith(".ts", StringComparison.OrdinalIgnoreCase)
        || path.EndsWith(".tsx", StringComparison.OrdinalIgnoreCase)
        || path.EndsWith(".mts", StringComparison.OrdinalIgnoreCase)
        || path.EndsWith(".cts", StringComparison.OrdinalIgnoreCase);

    public static string DefaultBundlePath() =>
        Environment.GetEnvironmentVariable("CLUSTER_CHANGES_TS_ANALYZER")
        ?? Path.Combine(AppContext.BaseDirectory, "ts-analyzer", "ts-analyzer.js");

    public async Task<AnalysisResult> AnalyzeAsync(AnalysisRequest request, CancellationToken cancellationToken = default)
    {
        var bundle = bundlePath ?? DefaultBundlePath();
        if (!File.Exists(bundle))
        {
            return Failed($"TS: analyzer bundle not found at {bundle}; TypeScript files are not analyzed.");
        }

        var requestFile = Path.Combine(Path.GetTempPath(), $"cluster-changes-ts-{Guid.NewGuid():N}.json");
        await File.WriteAllTextAsync(requestFile, JsonSerializer.Serialize(request), cancellationToken);
        try
        {
            var psi = new ProcessStartInfo(nodePath ?? "node")
            {
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
            };
            psi.ArgumentList.Add("--max-old-space-size=8192");
            psi.ArgumentList.Add(bundle);
            psi.ArgumentList.Add(requestFile);

            Process process;
            try
            {
                process = Process.Start(psi)!;
            }
            catch (Exception ex)
            {
                return Failed($"TS: cannot start Node.js ({ex.Message}); TypeScript files are not analyzed.");
            }

            using (process)
            {
                var stdout = process.StandardOutput.ReadToEndAsync(cancellationToken);
                var stderr = process.StandardError.ReadToEndAsync(cancellationToken);
                await process.WaitForExitAsync(cancellationToken);
                if (process.ExitCode != 0)
                {
                    return Failed($"TS: analyzer failed ({process.ExitCode}): {(await stderr).Trim()}");
                }

                return JsonSerializer.Deserialize<AnalysisResult>(await stdout)
                       ?? Failed("TS: analyzer returned no result.");
            }
        }
        finally
        {
            File.Delete(requestFile);
        }
    }

    private static AnalysisResult Failed(string message) => new([], [message]);
}
