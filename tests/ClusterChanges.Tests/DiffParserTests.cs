using ClusterChanges.Cli;
using ClusterChanges.Git;
using ClusterChanges.Model;

namespace ClusterChanges.Tests;

public class DiffParserTests
{
    [Fact]
    public void Parses_hunks_renames_additions_deletions_and_binaries()
    {
        const string patch = """
            diff --git a/src/A.cs b/src/A.cs
            index 1..2 100644
            --- a/src/A.cs
            +++ b/src/A.cs
            @@ -3 +3,2 @@ class A
            -old
            +new
            +new2
            @@ -10,2 +11,0 @@
            --- removed line that looks like a header
            -x
            diff --git a/old/B.cs b/new/B.cs
            similarity index 90%
            rename from old/B.cs
            rename to new/B.cs
            index 1..2 100644
            --- a/old/B.cs
            +++ b/new/B.cs
            @@ -1,0 +2 @@
            +added
            diff --git a/C.ts b/C.ts
            new file mode 100644
            --- /dev/null
            +++ b/C.ts
            @@ -0,0 +1,3 @@
            +a
            +b
            +c
            diff --git a/D.cs b/D.cs
            deleted file mode 100644
            --- a/D.cs
            +++ /dev/null
            @@ -1 +0,0 @@
            -gone
            diff --git a/img.png b/img.png
            Binary files a/img.png and b/img.png differ
            diff --git "a/sp ace\303\251.cs" "b/sp ace\303\251.cs"
            --- "a/sp ace\303\251.cs"
            +++ "b/sp ace\303\251.cs"
            @@ -1 +1 @@
            """;

        var files = DiffParser.Parse(patch);

        Assert.Equal(6, files.Count);
        Assert.Equal([new Hunk(0, 3, 1, 3, 2), new Hunk(1, 10, 2, 11, 0)], files[0].Hunks);
        Assert.Equal(("old/B.cs", "new/B.cs", FileChangeKind.Renamed), (files[1].OldPath, files[1].NewPath, files[1].Kind));
        Assert.Equal(new Hunk(2, 1, 0, 2, 1), Assert.Single(files[1].Hunks));
        Assert.Equal((null, "C.ts", FileChangeKind.Added), (files[2].OldPath, files[2].NewPath, files[2].Kind));
        Assert.Equal(("D.cs", null, FileChangeKind.Deleted), (files[3].OldPath, files[3].NewPath, files[3].Kind));
        Assert.True(files[4].IsBinary);
        Assert.Empty(files[4].Hunks);
        Assert.Equal("sp aceé.cs", files[5].NewPath);
    }

    [Theory]
    [InlineData("src/Data/Migrations/20240101_Init.cs", true)]
    [InlineData("src/Data/Migrations/AppDbContextModelSnapshot.cs", true)]
    [InlineData("src/Api/Generated/Client.g.cs", true)]
    [InlineData("src/Ui/Form1.Designer.cs", true)]
    [InlineData("src/WebUI/ClientApp/package-lock.json", true)]
    [InlineData("src/Api/Migrations.cs", false)]
    [InlineData("src/Api/OrderService.cs", false)]
    public void Default_excludes_match_generated_code(string path, bool excluded)
    {
        Assert.Equal(excluded, new PathFilter(PathFilter.DefaultExcludes).Match(path) is not null);
    }

    [Theory]
    [InlineData("shop-api/sources/tests/Shop.Logic.Tests/Import/ImportOrderTests.cs", true)]
    [InlineData("src/Orders.UnitTests/Fixtures/Builder.cs", true)]
    [InlineData("src/Api/OrderServiceTest.cs", true)]
    [InlineData("client/src/app/shared/order-address.spec.ts", true)]
    [InlineData("client/src/app/__mocks__/http.ts", true)]
    [InlineData("src/Api/OrderService.cs", false)]
    [InlineData("client/src/app/shared/order-address.ts", false)]
    [InlineData("src/Api/Contest.cs", false)]
    public void Test_patterns_match_test_code_only(string path, bool isTest)
    {
        Assert.Equal(isTest, PathFilter.ForTests().Match(path) is not null);
    }
}
