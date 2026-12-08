using System.Diagnostics;
using System.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using OpenTelemetry.Trace;
using Serilog;

namespace AMiracle.Monitoring.AspNetCore.Tests;

/// <summary>Review round 2 of Task 6 (K1, K2, I4-I7, I10, M1, M7, M8).</summary>
public class ReviewRound2Tests
{
    static Dictionary<string, string?> Config(params (string Key, string? Value)[] extra)
    {
        var d = new Dictionary<string, string?>
        {
            ["AMIRACLE_APP"] = "orders", ["AMIRACLE_ENV"] = "production",
            ["AMIRACLE_INGEST_KEY"] = TestApp.Key, ["AMIRACLE_INGEST_ENDPOINT"] = TestApp.DeadEndpoint,
            ["SENTRY_DSN"] = TestApp.Dsn,
        };
        foreach (var (k, v) in extra) d[k] = v;
        return d;
    }

    static void AssertAbsent(string text, params string[] values)
    {
        foreach (var leaked in values)
        {
            var at = text.IndexOf(leaked, StringComparison.OrdinalIgnoreCase);
            Assert.True(at < 0, $"'{leaked}' leaked here: ...{text[Math.Max(0, at - 160)..Math.Min(text.Length, at + 40)]}...");
        }
    }

    // K1 + M1 ---------------------------------------------------------------------------------

    [Fact]
    public async Task A_repeated_credential_placeholder_is_masked_everywhere_and_never_breaks_the_request()
    {
        await using var app = await TestApp.StartAsync(Config());

        var res = await app.Client.GetAsync("/dup");

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var record = Assert.Single(app.ExportedLogs, l => l.Attributes?.Any(a => a.Key == "{OriginalFormat}" && ((string?)a.Value)!.StartsWith("Token", StringComparison.Ordinal)) == true);
        Assert.Equal("Token **** then **** for 3.1", record.FormattedMessage); // format specifier kept, invariant culture
        Assert.All(record.Attributes!.Where(a => a.Key == "Token"), a => Assert.Equal("****", a.Value));
    }

    [Theory]
    [InlineData("Hi {Name}, {{literal}} {Count,4}", "Hi bob, {literal}    7")]
    [InlineData("{A} {B}", "(null) 1, 2")]
    public void Rendering_matches_microsoft_extensions_logging(string template, string expected)
    {
        var values = template.StartsWith("Hi", StringComparison.Ordinal)
            ? new List<KeyValuePair<string, object?>> { new("Name", "bob"), new("Count", 7), new("{OriginalFormat}", template) }
            : [new("A", null), new("B", new[] { 1, 2 }), new("{OriginalFormat}", template)];

        Assert.Equal(expected, Pii.RenderMasked(template, values));
    }

    [Fact]
    public void Values_inside_rendered_text_are_found_by_template_for_any_type()
    {
        var (text, secrets) = Pii.MaskRendered("Login for {UserPassword} with {ApiKey} by {User}",
            "Login for OBJPW-2 with 11111111-2222-3333-4444-555555555555 by bob");

        Assert.Equal("Login for **** with **** by bob", text);
        Assert.Equal(["OBJPW-2", "11111111-2222-3333-4444-555555555555"], secrets);
    }

    // K2 + I4 ---------------------------------------------------------------------------------

    [Fact]
    public async Task Glitchtip_receives_no_credential_from_breadcrumbs_objects_exception_data_headers_or_encoded_paths()
    {
        await using var app = await TestApp.StartAsync(Config());
        using var req = new HttpRequestMessage(HttpMethod.Get, "/leaky/Bearer%20MWBEARERTOKEN99");
        req.Headers.TryAddWithoutValidation("User-Agent", "Mozilla/5.0 (ua-mail@example.com) Bearer UABEARER123456");

        await Assert.ThrowsAsync<InvalidOperationException>(() => app.Client.SendAsync(req));

        var all = string.Join("\n", await app.SentryTransport.WaitForAsync(e => e.Contains("leaky failed", StringComparison.Ordinal)));
        Assert.Contains("leaky failed", all, StringComparison.Ordinal);
        Assert.Contains("logged in", all, StringComparison.Ordinal); // the breadcrumb is there, masked
        AssertAbsent(all,
            "CRUMBPW-secret-4", "CRUMBTOKEN-secret-5",            // breadcrumbs: string and object values
            "OBJPW-secret-2", "OBJKEY-secret-3",                  // LogError event with object values
            "ANONPW-secret-9", "anon-mail@example.com",           // an anonymous object's properties
            "DATAPW-secret-1", "data-mail@example.com",           // Exception.Data
            "ua-mail@example.com", "UABEARER123456",              // a kept header's value
            "MWBEARERTOKEN99");                                   // percent-encoded in the path
    }

    [Fact]
    public void Scrubbing_a_megabyte_is_quick()
    {
        var inputs = new[] { string.Concat(Enumerable.Repeat("token", 200_000)), string.Concat(Enumerable.Repeat("?tokenx", 150_000)) };
        var watch = Stopwatch.StartNew();
        foreach (var input in inputs) Errors.Scrub(input);
        Assert.True(watch.Elapsed < TimeSpan.FromSeconds(1), $"took {watch.Elapsed}");
    }

    // I5, M7, M8 ------------------------------------------------------------------------------

    [Theory]
    [InlineData("https://key@errors.example.com/1/", "https://key@errors.example.com/1")]
    [InlineData("https://:secret@errors.example.com/1", null)]
    [InlineData("https://key@errors.example.com/", null)]
    [InlineData("https://key@errors.example.com/path/7", "https://key@errors.example.com/path/7")]
    public void Dsns_are_normalized_or_rejected_before_sentry_sees_them(string dsn, string? expected) =>
        Assert.Equal(expected, OptionsResolver.NormalizeDsn(dsn));

    [Theory]
    [InlineData("https://key@errors.example.com/1/")]
    [InlineData("https://:secret@errors.example.com/1")]
    public async Task Dsn_edge_cases_never_stop_the_app(string dsn)
    {
        await using var app = await TestApp.StartAsync(Config(("SENTRY_DSN", dsn)));

        Assert.Equal(HttpStatusCode.OK, (await app.Client.GetAsync("/ok")).StatusCode);
    }

    [Fact]
    public async Task An_endpoint_with_credentials_is_refused_and_they_are_not_logged()
    {
        await using var app = await TestApp.StartAsync(Config(("AMIRACLE_INGEST_ENDPOINT", "https://user:URLPASS-77@ingest.example.com")));

        Assert.Null(app.App.Services.GetService<TracerProvider>());
        AssertAbsent(string.Join("\n", app.Lines.Lines.Select(l => l.Message)), "URLPASS-77");
    }

    [Fact]
    public async Task A_relative_endpoint_set_in_code_is_a_warning_not_a_crash()
    {
        await using var app = await TestApp.StartAsync(Config(), o => o.IngestEndpoint = new Uri("/v1", UriKind.Relative));

        Assert.Equal(HttpStatusCode.OK, (await app.Client.GetAsync("/ok")).StatusCode);
        Assert.Contains(app.Lines.Lines, l => l.Level == LogLevel.Warning && l.Message.Contains("IngestEndpoint", StringComparison.Ordinal));
    }

    // I6 -------------------------------------------------------------------------------------

    [Fact]
    public async Task Registering_the_options_type_yourself_does_not_switch_monitoring_off()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Configuration.Sources.Clear();
        builder.Configuration.AddInMemoryCollection(Config());
        builder.Services.AddSingleton(new AMiracleMonitoringOptions { App = "mine" });
        builder.AddAMiracleMonitoring();
        await using var app = builder.Build();

        Assert.NotNull(app.Services.GetService<TracerProvider>());
    }

    [Fact]
    public async Task A_second_call_with_settings_is_reported()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Configuration.Sources.Clear();
        builder.Configuration.AddInMemoryCollection(Config(("SENTRY_DSN", null)));
        var lines = new CapturingLoggerProvider();
        builder.Logging.AddProvider(lines);
        builder.AddAMiracleMonitoring();
        builder.AddAMiracleMonitoring(o => o.ExportLogs = false);
        await using var app = builder.Build();
        await app.StartAsync();

        Assert.Contains(lines.Lines, l => l.Level == LogLevel.Warning && l.Message.Contains("more than once", StringComparison.Ordinal));
        await app.StopAsync();
    }

    // I10 ------------------------------------------------------------------------------------

    [Fact]
    public async Task Shutdown_with_default_timeouts_a_dead_dsn_and_serilog_stays_within_dockers_grace_period()
    {
        // Not TestApp: it shortens ExportTimeout. Everything here is the package default.
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Configuration.Sources.Clear();
        builder.Configuration.AddInMemoryCollection(Config(
            ("AMIRACLE_INGEST_ENDPOINT", "http://10.255.255.1:4318"),
            ("SENTRY_DSN", "https://0123456789abcdef0123456789abcdef@10.255.255.1/42")));
        builder.AddAMiracleMonitoring();
        builder.Services.AddSerilog((services, log) => log.WriteTo.AMiracleMonitoring(services));
        var app = builder.Build();
        app.MapGet("/fail", (HttpContext _) => throw new InvalidOperationException("queued for a dead GlitchTip"));
        await app.StartAsync();
        var client = app.GetTestClient();
        for (var i = 0; i < 3; i++)
        {
            await client.GetAsync(new Uri("/fail", UriKind.Relative)).ContinueWith(_ => { }, TaskScheduler.Default);
        }

        var watch = Stopwatch.StartNew();
        await app.StopAsync();
        await app.DisposeAsync();
        watch.Stop();

        Assert.True(watch.Elapsed < TimeSpan.FromSeconds(9), $"shutdown took {watch.Elapsed}");
    }
}
