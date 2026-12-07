using ClusterChanges.Cli;
using ClusterChanges.Core;
using ClusterChanges.Output;

namespace ClusterChanges.Tests;

public class EndToEndTests
{
    private static string[][] Groups(Report report) =>
        report.Steps.Select(s => s.Hunks.Select(h => $"{Path.GetFileName(h.File)}:{(h.NewRange.Count > 0 ? h.NewRange.Start : -h.OldRange.Start)}").Order(StringComparer.Ordinal).ToArray())
            .OrderBy(g => g[0], StringComparer.Ordinal)
            .ToArray();

    private static ReportStep StepWith(Report report, string file) =>
        report.Steps.Single(s => s.Hunks.Any(h => h.File.EndsWith(file, StringComparison.Ordinal)));

    private static TempRepo CSharpRepo()
    {
        var repo = new TempRepo()
            .Write("Shop/Shop.csproj", """<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>""")
            .Write("Shop/OrderService.cs", """
                namespace Shop;

                public class OrderService
                {
                    private readonly List<int> orders = new();

                    public int Place(int id)
                    {
                        orders.Add(id);
                        return id;
                    }
                }
                """)
            .Write("Shop/OrdersController.cs", """
                namespace Shop;

                public class OrdersController
                {
                    private readonly OrderService service = new();

                    public object Create(int id)
                    {
                        return service.Place(id);
                    }

                    public object Total()
                    {
                        return 0;
                    }

                    public object Ping()
                    {
                        return "pong";
                    }
                }
                """)
            .Write("Shop/Helpers.cs", """
                namespace Shop;

                public static class Clock
                {
                    public static DateTime Now() => DateTime.UtcNow;
                }

                public static class Other
                {
                    public static int X()
                    {
                        var a = 1;
                        var b = 2;
                        var c = 3;
                        return a + b + c;
                    }
                }
                """)
            .Write("Shop/Coupon.cs", """
                namespace Shop;

                public class Coupon
                {
                    public decimal Rate { get; set; }

                    public decimal Apply(decimal total)
                    {
                        return total * (1 - Rate);
                    }
                }
                """)
            .Write("Shop/Checkout.cs", """
                namespace Shop;

                public class Checkout
                {
                    public decimal Pay(Coupon coupon, decimal total)
                    {
                        total = coupon.Apply(total);
                        return total;
                    }
                }
                """)
            .Write("Shop/appsettings.json", "{ \"a\": 1 }")
            .Commit("base")
            .Branch("feature");

        repo.Write("Shop/OrderService.cs", """
                namespace Shop;

                public class OrderService
                {
                    private readonly List<int> orders = new();

                    public int Place(int id, string channel)
                    {
                        orders.Add(id);
                        return id;
                    }
                }
                """)
            .Write("Shop/OrdersController.cs", """
                namespace Shop;

                public class OrdersController
                {
                    private readonly OrderService service = new();

                    public object Create(int id)
                    {
                        return service.Place(id, "web");
                    }

                    public object Total()
                    {
                        var now = Clock.Now();
                        return 0;
                    }

                    public object Ping()
                    {
                        Clock.Now();
                        return "pong";
                    }
                }
                """)
            .Write("Shop/Helpers.cs", """
                namespace Shop;

                public static class Clock
                {
                    public static DateTime Now() => DateTime.UtcNow;
                }

                public static class Other
                {
                    public static int X()
                    {
                        var a = 10;
                        var b = 2;
                        var c = 30;
                        return a + b + c;
                    }
                }
                """)
            .Write("Shop/Coupon.cs", """
                namespace Shop;

                public class Coupon
                {
                    public decimal Rate { get; set; }
                }
                """)
            .Write("Shop/Checkout.cs", """
                namespace Shop;

                public class Checkout
                {
                    public decimal Pay(Coupon coupon, decimal total)
                    {
                        return total;
                    }
                }
                """)
            .Write("Shop/appsettings.json", "{ \"a\": 2 }")
            .Write("Shop/Migrations/20240101_Init.cs", "namespace Shop.Migrations; public class Init { }")
            .Commit("feature");
        return repo;
    }

    [Fact]
    public async Task CSharp_changeset_is_partitioned_by_the_three_relations()
    {
        using var repo = CSharpRepo();

        var report = await ClusterChangesRunner.RunAsync(new RunOptions { Repo = repo.Root, Base = "main", Head = "feature" }, cancellationToken: TestContext.Current.CancellationToken);

        Assert.Empty(report.Diagnostics);
        Assert.Equal(
            [
                ["Checkout.cs:-7", "Coupon.cs:-6"],
                ["Helpers.cs:12", "Helpers.cs:14"],
                ["OrderService.cs:7", "OrdersController.cs:9"],
                ["OrdersController.cs:14", "OrdersController.cs:20"],
                ["appsettings.json:1"],
            ],
            Groups(report));

        var signature = StepWith(report, "OrderService.cs");
        Assert.False(signature.Trivial);
        var defUse = Assert.Single(signature.Relations);
        Assert.Equal(RelationRules.DefUse, defUse.Rule);
        Assert.Equal("M:Shop.OrderService.Place(System.Int32,System.String)~System.Int32", defUse.Symbol);
        Assert.Equal(RelationStrength.Strong, defUse.Strength);
        Assert.Equal(
            [["Shop/OrderService.cs"], ["Shop/OrdersController.cs"]],
            signature.Layers!.Select(l => l.Units.SelectMany(u => u.Files).ToArray()).ToArray());

        var useUse = report.Steps.Single(s => s.Hunks.Count == 2 && s.Hunks.All(h => h.File.EndsWith("OrdersController.cs", StringComparison.Ordinal)));
        Assert.All(useUse.Relations, r => Assert.Equal(RelationRules.UseUse, r.Rule));
        Assert.Contains(useUse.Relations, r => r.Symbol == "M:Shop.Clock.Now~System.DateTime");

        Assert.Equal(StepKinds.NonTrivial, StepWith(report, "Coupon.cs").Kind);
        Assert.Equal(StepKinds.TrivialInMethod, StepWith(report, "Helpers.cs").Kind);
        Assert.Equal(StepKinds.NonCode, StepWith(report, "appsettings.json").Kind);
        Assert.Equal("Shop/Migrations/20240101_Init.cs", Assert.Single(report.Excluded).File);
    }

    [Fact]
    public async Task Exclude_tests_removes_test_files_from_steps_and_from_analysis()
    {
        using var repo = CSharpRepo();
        repo.Write("Shop/Tests/OrderServiceTests.cs", """
                namespace Shop.Tests;

                public class OrderServiceTests
                {
                    public void Places() => new OrderService().Place(1, "test");
                }
                """)
            .Commit("tests");
        var ct = TestContext.Current.CancellationToken;

        var withTests = await ClusterChangesRunner.RunAsync(new RunOptions { Repo = repo.Root, Base = "main", Head = "feature" }, cancellationToken: ct);
        var withoutTests = await ClusterChangesRunner.RunAsync(new RunOptions { Repo = repo.Root, Base = "main", Head = "feature", ExcludeTests = true }, cancellationToken: ct);

        Assert.Contains(StepWith(withTests, "OrderService.cs").Hunks, h => h.File.EndsWith("OrderServiceTests.cs", StringComparison.Ordinal));
        Assert.DoesNotContain(withoutTests.Steps.SelectMany(s => s.Hunks), h => h.File.Contains("Tests", StringComparison.Ordinal));
        Assert.Contains(withoutTests.Excluded, e => e.File == "Shop/Tests/OrderServiceTests.cs" && e.Pattern.StartsWith("test:", StringComparison.Ordinal));
        Assert.Equal(2, StepWith(withoutTests, "OrderService.cs").Hunks.Count);
    }

    [Fact]
    public async Task After_only_mode_does_not_relate_deletions()
    {
        using var repo = CSharpRepo();

        var report = await ClusterChangesRunner.RunAsync(new RunOptions { Repo = repo.Root, Base = "main", Head = "feature", AfterOnly = true }, cancellationToken: TestContext.Current.CancellationToken);

        Assert.NotEqual(StepWith(report, "Coupon.cs").Id, StepWith(report, "Checkout.cs").Id);
        Assert.True(StepWith(report, "Coupon.cs").Trivial);
    }

    [Fact]
    public async Task TypeScript_changeset_relates_dto_changes_object_literals_and_shared_helpers()
    {
        Assert.SkipUnless(NodeAvailable(), "Node.js is required for the TypeScript analyzer.");
        using var repo = new TempRepo()
            .Write("web/tsconfig.json", """{ "compilerOptions": { "baseUrl": "./", "paths": { "@app/*": ["src/app/*"] }, "strict": true, "experimentalDecorators": true, "target": "ES2022", "module": "ES2022", "moduleResolution": "bundler" } }""")
            .Write("web/src/app/models/order.ts", """
                export interface OrderDto {
                  id: number;
                  total: number;
                }
                """)
            .Write("web/src/app/services/order.service.ts", """
                import { Injectable } from '@angular/core';
                import { OrderDto } from '@app/models/order';

                @Injectable({ providedIn: 'root' })
                export class OrderService {
                  place(id: number): OrderDto {
                    const order: OrderDto = { id, total: 0 };
                    return order;
                  }
                }
                """)
            .Write("web/src/app/orders/orders.component.ts", """
                import { Component } from '@angular/core';
                import { OrderService } from '../services/order.service';

                @Component({ selector: 'app-orders', templateUrl: './orders.component.html' })
                export class OrdersComponent {
                  constructor(private readonly service: OrderService) {}

                  ping() {
                    return 'pong';
                  }

                  total() {
                    return 0;
                  }
                }
                """)
            .Write("web/src/app/util/format.ts", """
                export function formatMoney(v: number): string {
                  return v.toFixed(2);
                }

                export function other(): number {
                  return 1;
                }
                """)
            .Write("web/src/app/orders/orders.component.html", "<div>orders</div>")
            .Commit("base")
            .Branch("feature")
            .Write("web/src/app/models/order.ts", """
                export interface OrderDto {
                  id: number;
                  total: number;
                  currency: string;
                }
                """)
            .Write("web/src/app/services/order.service.ts", """
                import { Injectable } from '@angular/core';
                import { OrderDto } from '@app/models/order';

                @Injectable({ providedIn: 'root' })
                export class OrderService {
                  place(id: number): OrderDto {
                    const order: OrderDto = { id, total: 0, currency: 'EUR' };
                    return order;
                  }
                }
                """)
            .Write("web/src/app/orders/orders.component.ts", """
                import { Component } from '@angular/core';
                import { OrderService } from '../services/order.service';
                import { formatMoney } from '../util/format';

                @Component({ selector: 'app-orders', templateUrl: './orders.component.html' })
                export class OrdersComponent {
                  constructor(private readonly service: OrderService) {}

                  ping() {
                    return formatMoney(1);
                  }

                  total() {
                    return formatMoney(0);
                  }
                }
                """)
            .Write("web/src/app/util/format.ts", """
                export function formatMoney(v: number): string {
                  return v.toFixed(2);
                }

                export function other(): number {
                  return 2;
                }
                """)
            .Write("web/src/app/orders/orders.component.html", "<div>orders!</div>")
            .Commit("feature");

        var report = await ClusterChangesRunner.RunAsync(new RunOptions { Repo = repo.Root, Base = "main", Head = "feature" }, cancellationToken: TestContext.Current.CancellationToken);

        Assert.Empty(report.Diagnostics);
        Assert.Equal(
            [
                ["format.ts:6"],
                ["order.service.ts:7", "order.ts:4"],
                ["orders.component.html:1"],
                ["orders.component.ts:10", "orders.component.ts:14", "orders.component.ts:3"],
            ],
            Groups(report));
        var dto = StepWith(report, "order.ts");
        Assert.Contains(dto.Relations, r => r.Rule == RelationRules.DefUse && r.Symbol == "web/src/app/models/order.ts#OrderDto.currency");
        Assert.Equal(
            [["web/src/app/models/order.ts"], ["web/src/app/services/order.service.ts"]],
            dto.Layers!.Select(l => l.Units.SelectMany(u => u.Files).ToArray()).ToArray());

        var helpers = StepWith(report, "orders.component.ts");
        Assert.All(helpers.Relations, r => Assert.Equal(RelationRules.UseUse, r.Rule));
        var formatMoney = helpers.Relations.Single(r => r.Symbol.EndsWith("#formatMoney", StringComparison.Ordinal));
        var importHunk = helpers.Hunks.Single(h => h.NewRange.Start == 3).Id;
        Assert.Equal([importHunk], formatMoney.ImportOnlyUses);
        Assert.Equal(RelationStrength.Strong, formatMoney.Strength);
    }

    private static bool NodeAvailable()
    {
        try
        {
            using var p = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("node", "--version") { RedirectStandardOutput = true })!;
            p.WaitForExit();
            return p.ExitCode == 0 && File.Exists(ClusterChanges.TypeScript.TypeScriptAnalyzer.DefaultBundlePath());
        }
        catch (Exception)
        {
            return false;
        }
    }
}
