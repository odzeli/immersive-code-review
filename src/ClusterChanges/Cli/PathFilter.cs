/*
 * Decision rationale: Gitignore-style path filter
 *
 * What: Matches repository-relative paths against glob patterns (`**`, `*`, `?`), case-insensitively.
 *
 * Why: Generated code (EF migrations, *.g.cs, designer files) has no review value and would only add
 *   trivial steps; the user must be able to extend or disable the default list.
 *
 * Decision: A tiny glob-to-regex translation; Microsoft.Extensions.FileSystemGlobbing was rejected because it
 *   matches against a directory tree, while here only path strings from the diff are available.
 *
 * Consequences:
 *   - A pattern without '/' matches the file name in any directory (like .gitignore).
 *   - TestPatterns is a separate list: tests are removed from analysis entirely (--exclude-tests), while
 *     DefaultExcludes only hide generated code from the steps. Test patterns are case-sensitive so that names
 *     like Contest.cs are not mistaken for *Test.cs.
 */
using System.Text;
using System.Text.RegularExpressions;

namespace ClusterChanges.Cli;

public sealed class PathFilter
{
    public static readonly IReadOnlyList<string> DefaultExcludes =
    [
        "*.g.cs",
        "*.g.i.cs",
        "*.designer.cs",
        "*.generated.cs",
        "*.feature.cs",
        "**/Migrations/*.cs",
        "**/bin/**",
        "**/obj/**",
        "package-lock.json",
        "npm-shrinkwrap.json",
        "yarn.lock",
        "pnpm-lock.yaml",
        "packages.lock.json",
    ];

    private readonly List<(string Pattern, Regex Regex)> patterns;

    /// <summary>
    /// Test code (used with --exclude-tests): xUnit/NUnit/MSTest projects and files, Angular/Jest/Vitest specs.
    /// </summary>
    public static readonly IReadOnlyList<string> TestPatterns =
    [
        "*Tests.cs",
        "*Test.cs",
        "**/*.Tests/**",
        "**/*.Test/**",
        "**/*.UnitTests/**",
        "**/*.IntegrationTests/**",
        "**/tests/**",
        "**/Tests/**",
        "**/test/**",
        "**/Test/**",
        "*.spec.ts",
        "*.test.ts",
        "*.spec.tsx",
        "*.test.tsx",
        "**/__tests__/**",
        "**/__mocks__/**",
    ];

    public PathFilter(IEnumerable<string> globs, bool ignoreCase = true)
    {
        patterns = globs.Select(g => (g, ToRegex(g, ignoreCase))).ToList();
    }

    /// <summary>Case-sensitive so that "Contest.cs" or "Latest.cs" are not taken for "*Test.cs".</summary>
    public static PathFilter ForTests() => new(TestPatterns, ignoreCase: false);

    public string? Match(string? path)
    {
        if (path is null)
        {
            return null;
        }

        foreach (var (pattern, regex) in patterns)
        {
            if (regex.IsMatch(path))
            {
                return pattern;
            }
        }

        return null;
    }

    internal static Regex ToRegex(string glob, bool ignoreCase = true)
    {
        glob = glob.Replace('\\', '/').TrimStart('/');
        if (!glob.Contains('/'))
        {
            glob = "**/" + glob;
        }

        var sb = new StringBuilder("^");
        for (var i = 0; i < glob.Length; i++)
        {
            var c = glob[i];
            if (c == '*' && i + 1 < glob.Length && glob[i + 1] == '*')
            {
                var slash = i + 2 < glob.Length && glob[i + 2] == '/';
                sb.Append(slash ? "(?:.*/)?" : ".*");
                i += slash ? 2 : 1;
            }
            else if (c == '*')
            {
                sb.Append("[^/]*");
            }
            else if (c == '?')
            {
                sb.Append("[^/]");
            }
            else
            {
                sb.Append(Regex.Escape(c.ToString()));
            }
        }

        sb.Append('$');
        return new Regex(sb.ToString(), (ignoreCase ? RegexOptions.IgnoreCase : RegexOptions.None) | RegexOptions.CultureInvariant);
    }
}
