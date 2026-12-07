using System.Diagnostics;

namespace ClusterChanges.Tests;

/// <summary>A throw-away git repository for end-to-end tests.</summary>
internal sealed class TempRepo : IDisposable
{
    private readonly string hooks = Directory.CreateTempSubdirectory("cc-hooks-").FullName;

    public TempRepo()
    {
        Root = Directory.CreateTempSubdirectory("cc-repo-").FullName;
        Git("init", "-q", "-b", "main");
        Git("config", "user.email", "test@example.com");
        Git("config", "user.name", "test");
        Git("config", "core.autocrlf", "false");
    }

    public string Root { get; }

    public TempRepo Write(string path, string content)
    {
        var full = Path.Combine(Root, path);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllText(full, content.ReplaceLineEndings("\n"));
        return this;
    }

    public TempRepo Delete(string path)
    {
        File.Delete(Path.Combine(Root, path));
        return this;
    }

    public TempRepo Commit(string message)
    {
        Git("add", "-A");
        Git("commit", "-q", "-m", message);
        return this;
    }

    public TempRepo Branch(string name)
    {
        Git("checkout", "-q", "-b", name);
        return this;
    }

    public string Git(params string[] args)
    {
        var psi = new ProcessStartInfo("git") { WorkingDirectory = Root, RedirectStandardOutput = true, RedirectStandardError = true };
        psi.ArgumentList.Add("-c");
        psi.ArgumentList.Add($"core.hooksPath={hooks}");
        foreach (var a in args)
        {
            psi.ArgumentList.Add(a);
        }

        using var p = Process.Start(psi)!;
        var output = p.StandardOutput.ReadToEnd();
        var error = p.StandardError.ReadToEnd();
        p.WaitForExit();
        if (p.ExitCode != 0)
        {
            throw new InvalidOperationException($"git {string.Join(' ', args)}: {error}");
        }

        return output;
    }

    public void Dispose()
    {
        foreach (var dir in new[] { Root, hooks })
        {
            try
            {
                foreach (var file in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories))
                {
                    File.SetAttributes(file, FileAttributes.Normal);
                }

                Directory.Delete(dir, recursive: true);
            }
            catch (IOException)
            {
            }
            catch (UnauthorizedAccessException)
            {
            }
        }
    }
}
