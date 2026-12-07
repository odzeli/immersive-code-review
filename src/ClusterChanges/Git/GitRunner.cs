/*
 * Decision rationale: Thin git process wrapper
 *
 * What: Runs git with arguments, returns stdout, throws with stderr on failure.
 *
 * Why: The tool needs merge-base, diff and worktree commands; LibGit2Sharp lacks worktree/rename parity
 *   with the git CLI and would add a native dependency.
 *
 * Decision: Shell out to the git CLI with an argument list (no shell quoting). Hooks are disabled and
 *   LFS smudging is skipped so worktree checkouts are side-effect free and fast.
 *
 * Consequences:
 *   - Requires git on PATH.
 *   - Output is read fully into memory; fine for diffs of review-sized changesets.
 */
using System.Diagnostics;
using System.Text;

namespace ClusterChanges.Git;

public sealed class GitException(string message) : Exception(message);

public sealed class GitRunner(string repo)
{
    private static readonly string EmptyHooksDir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "cluster-changes", "no-hooks")).FullName;

    public string Repo { get; } = repo;

    public string Run(params string[] args) => Run((IEnumerable<string>)args);

    public string Run(IEnumerable<string> args)
    {
        var psi = new ProcessStartInfo("git")
        {
            WorkingDirectory = Repo,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            StandardOutputEncoding = new UTF8Encoding(false),
            StandardErrorEncoding = new UTF8Encoding(false),
        };
        foreach (var a in new[] { "-c", "core.quotePath=false", "-c", $"core.hooksPath={EmptyHooksDir}", "-c", "color.ui=false" })
        {
            psi.ArgumentList.Add(a);
        }

        foreach (var a in args)
        {
            psi.ArgumentList.Add(a);
        }

        psi.Environment["GIT_LFS_SKIP_SMUDGE"] = "1";
        psi.Environment["GIT_TERMINAL_PROMPT"] = "0";

        using var process = Process.Start(psi) ?? throw new GitException("Failed to start git.");
        var stderrTask = process.StandardError.ReadToEndAsync();
        var stdout = process.StandardOutput.ReadToEnd();
        process.WaitForExit();
        var stderr = stderrTask.GetAwaiter().GetResult();
        if (process.ExitCode != 0)
        {
            throw new GitException($"git {string.Join(' ', psi.ArgumentList.Skip(6))} failed ({process.ExitCode}): {stderr.Trim()}");
        }

        return stdout;
    }

    public string ResolveCommit(string rev) => Run("rev-parse", "--verify", "--quiet", rev + "^{commit}").Trim();

    public string MergeBase(string a, string b) => Run("merge-base", a, b).Trim();

    public string TopLevel() => Run("rev-parse", "--show-toplevel").Trim();
}
