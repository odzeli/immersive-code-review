/*
 * Decision rationale: Parser for `git diff --unified=0 -M` output
 *
 * What: Converts raw patch text into FileChange records with exact old/new line ranges per hunk.
 *
 * Why: Hunks are the unit the algorithm works on; with zero context lines every hunk is exactly one
 *   contiguous diff-region (the paper's definition) before splitting at type/method boundaries.
 *
 * Decision: Parse only headers (diff --git, rename/copy, new/deleted file, ---/+++, Binary, @@) and ignore
 *   line bodies, because file contents come from the worktrees. Parsing `--numstat`/`--raw` was rejected:
 *   they lack line ranges.
 *
 * Consequences:
 *   - Paths are taken from ---/+++ (or rename/copy headers), with C-style quoting decoded.
 *   - Mode-only changes and pure renames produce a FileChange without hunks.
 */
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using ClusterChanges.Model;

namespace ClusterChanges.Git;

public static partial class DiffParser
{
    public static IReadOnlyList<FileChange> Parse(string patch)
    {
        var files = new List<FileChange>();
        FileBuilder? current = null;
        var hunkIndex = 0;

        foreach (var rawLine in patch.Split('\n'))
        {
            var line = rawLine.TrimEnd('\r');
            if (line.StartsWith("diff --git ", StringComparison.Ordinal))
            {
                Flush();
                current = new FileBuilder();
                ParseDiffGitHeader(line, current);
                continue;
            }

            if (current is null)
            {
                continue;
            }

            if (line.StartsWith("@@", StringComparison.Ordinal))
            {
                var m = HunkHeader().Match(line);
                if (!m.Success)
                {
                    throw new FormatException($"Unrecognized hunk header: {line}");
                }

                current.InHunks = true;
                current.Hunks.Add(new Hunk(
                    hunkIndex++,
                    int.Parse(m.Groups["os"].Value, CultureInfo.InvariantCulture),
                    m.Groups["oc"].Success ? int.Parse(m.Groups["oc"].Value, CultureInfo.InvariantCulture) : 1,
                    int.Parse(m.Groups["ns"].Value, CultureInfo.InvariantCulture),
                    m.Groups["nc"].Success ? int.Parse(m.Groups["nc"].Value, CultureInfo.InvariantCulture) : 1));
                continue;
            }

            if (current.InHunks)
            {
                continue;
            }

            if (line.StartsWith("rename from ", StringComparison.Ordinal))
            {
                current.OldPath = Unquote(line["rename from ".Length..]);
                current.Kind = FileChangeKind.Renamed;
            }
            else if (line.StartsWith("rename to ", StringComparison.Ordinal))
            {
                current.NewPath = Unquote(line["rename to ".Length..]);
                current.Kind = FileChangeKind.Renamed;
            }
            else if (line.StartsWith("copy from ", StringComparison.Ordinal))
            {
                current.OldPath = Unquote(line["copy from ".Length..]);
                current.Kind = FileChangeKind.Copied;
            }
            else if (line.StartsWith("copy to ", StringComparison.Ordinal))
            {
                current.NewPath = Unquote(line["copy to ".Length..]);
                current.Kind = FileChangeKind.Copied;
            }
            else if (line.StartsWith("new file mode", StringComparison.Ordinal))
            {
                current.Kind = FileChangeKind.Added;
            }
            else if (line.StartsWith("deleted file mode", StringComparison.Ordinal))
            {
                current.Kind = FileChangeKind.Deleted;
            }
            else if (line.StartsWith("Binary files ", StringComparison.Ordinal) || line == "GIT binary patch")
            {
                current.IsBinary = true;
            }
            else if (line.StartsWith("--- ", StringComparison.Ordinal))
            {
                current.OldPath = StripPrefix(Unquote(line[4..]), "a/");
            }
            else if (line.StartsWith("+++ ", StringComparison.Ordinal))
            {
                current.NewPath = StripPrefix(Unquote(line[4..]), "b/");
            }
        }

        Flush();
        return files;

        void Flush()
        {
            if (current is null)
            {
                return;
            }

            var oldPath = current.Kind == FileChangeKind.Added ? null : current.OldPath;
            var newPath = current.Kind == FileChangeKind.Deleted ? null : current.NewPath;
            files.Add(new FileChange(oldPath, newPath, current.Kind, current.IsBinary, current.Hunks));
            current = null;
        }
    }

    private static void ParseDiffGitHeader(string line, FileBuilder builder)
    {
        // Fallback paths for changes without ---/+++ lines (pure renames, mode changes, binaries).
        var rest = line["diff --git ".Length..];
        string? a = null;
        string? b = null;
        if (rest.StartsWith('"'))
        {
            var end = FindClosingQuote(rest, 0);
            a = Unquote(rest[..(end + 1)]);
            b = Unquote(rest[(end + 1)..].TrimStart());
        }
        else
        {
            var idx = rest.IndexOf(" b/", StringComparison.Ordinal);
            if (idx > 0)
            {
                a = rest[..idx];
                b = Unquote(rest[(idx + 1)..]);
            }
        }

        builder.OldPath = a is null ? null : StripPrefix(a, "a/");
        builder.NewPath = b is null ? null : StripPrefix(b, "b/");
    }

    private static string? StripPrefix(string path, string prefix)
    {
        if (path == "/dev/null")
        {
            return null;
        }

        return path.StartsWith(prefix, StringComparison.Ordinal) ? path[prefix.Length..] : path;
    }

    private static int FindClosingQuote(string s, int start)
    {
        for (var i = start + 1; i < s.Length; i++)
        {
            if (s[i] == '\\')
            {
                i++;
            }
            else if (s[i] == '"')
            {
                return i;
            }
        }

        return s.Length - 1;
    }

    internal static string Unquote(string value)
    {
        value = value.TrimEnd('\t');
        if (value.Length < 2 || value[0] != '"' || value[^1] != '"')
        {
            return value;
        }

        var bytes = new List<byte>();
        for (var i = 1; i < value.Length - 1; i++)
        {
            var c = value[i];
            if (c != '\\')
            {
                bytes.AddRange(Encoding.UTF8.GetBytes(c.ToString()));
                continue;
            }

            var n = value[++i];
            switch (n)
            {
                case 'n': bytes.Add((byte)'\n'); break;
                case 't': bytes.Add((byte)'\t'); break;
                case 'r': bytes.Add((byte)'\r'); break;
                case 'a': bytes.Add(7); break;
                case 'b': bytes.Add(8); break;
                case 'f': bytes.Add(12); break;
                case 'v': bytes.Add(11); break;
                case '"': bytes.Add((byte)'"'); break;
                case '\\': bytes.Add((byte)'\\'); break;
                default:
                    if (n is >= '0' and <= '7' && i + 2 < value.Length)
                    {
                        bytes.Add(Convert.ToByte(value.Substring(i, 3), 8));
                        i += 2;
                    }
                    else
                    {
                        bytes.Add((byte)n);
                    }

                    break;
            }
        }

        return Encoding.UTF8.GetString(bytes.ToArray());
    }

    [GeneratedRegex(@"^@@ -(?<os>\d+)(?:,(?<oc>\d+))? \+(?<ns>\d+)(?:,(?<nc>\d+))? @@")]
    private static partial Regex HunkHeader();

    private sealed class FileBuilder
    {
        public string? OldPath { get; set; }

        public string? NewPath { get; set; }

        public FileChangeKind Kind { get; set; } = FileChangeKind.Modified;

        public bool IsBinary { get; set; }

        public bool InHunks { get; set; }

        public List<Hunk> Hunks { get; } = [];
    }
}
