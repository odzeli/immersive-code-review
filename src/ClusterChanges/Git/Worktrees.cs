/*
 * Decision rationale: Temporary worktrees for the base and head commits
 *
 * What: Checks out the two compared commits into detached worktrees under %TEMP% and removes them on Dispose.
 *
 * Why: Roslyn and the TypeScript compiler need both versions of the code on disk to build two semantic
 *   models; the user's working copy must stay untouched.
 *
 * Decision: `git worktree add --detach` shares the object store, so it is cheaper than a clone.
 *   Reading blobs with `git cat-file` was rejected because MSBuildWorkspace needs real project files.
 *
 * Consequences:
 *   - Worktrees have no bin/obj/node_modules; restore is only performed in msbuild mode.
 *   - If the process is killed, `git worktree prune` cleans the leftovers on the next run.
 */
namespace ClusterChanges.Git;

public sealed class Worktrees : IDisposable
{
    private readonly GitRunner git;
    private readonly bool keep;

    private Worktrees(GitRunner git, string root, string oldRoot, string newRoot, bool keep)
    {
        this.git = git;
        this.keep = keep;
        Root = root;
        OldRoot = oldRoot;
        NewRoot = newRoot;
    }

    public string Root { get; }

    public string OldRoot { get; }

    public string NewRoot { get; }

    public static Worktrees Create(GitRunner git, string baseCommit, string headCommit, bool keep)
    {
        try
        {
            git.Run("worktree", "prune");
        }
        catch (GitException)
        {
            // Best effort cleanup of stale worktrees from killed runs.
        }

        var root = Path.Combine(Path.GetTempPath(), "cluster-changes", Guid.NewGuid().ToString("N")[..12]);
        var oldRoot = Path.Combine(root, "base");
        var newRoot = Path.Combine(root, "head");
        Directory.CreateDirectory(root);
        git.Run("worktree", "add", "--detach", "--force", oldRoot, baseCommit);
        git.Run("worktree", "add", "--detach", "--force", newRoot, headCommit);
        return new Worktrees(git, root, oldRoot, newRoot, keep);
    }

    public void Dispose()
    {
        if (keep)
        {
            return;
        }

        foreach (var dir in new[] { OldRoot, NewRoot })
        {
            try
            {
                git.Run("worktree", "remove", "--force", dir);
            }
            catch (GitException)
            {
                // Fall through to directory deletion below.
            }
        }

        try
        {
            if (Directory.Exists(Root))
            {
                Directory.Delete(Root, recursive: true);
            }

            git.Run("worktree", "prune");
        }
        catch (Exception)
        {
            // Leftovers in %TEMP% are harmless; prune on the next run removes their registrations.
        }
    }
}
