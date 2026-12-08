using System.Diagnostics;
using System.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using OpenTelemetry;
using OpenTelemetry.Logs;
using OpenTelemetry.Metrics;
using OpenTelemetry.Trace;

namespace AMiracle.Monitoring.AspNetCore.Tests;

/// <summary>Review round 1 of Task 6: the wire, bad settings, shutdown, workers, and what GlitchTip receives.</summary>
public class RobustnessTests
{
    static Dictionary<string, string?> To(string endpoint, params (string Key, string? Value)[] extra)
    {
        var d = new Dictionary<string, string?>
        {
            ["AMIRACLE_APP"] = "orders", ["AMIRACLE_ENV"] = "production",
            ["AMIRACLE_INGEST_KEY"] = TestApp.Key, ["AMIRACLE_INGEST_ENDPOINT"] = endpoint,
        };
        foreach (var (k, v) in extra) d[k] = v;
        return d;
    }

    static void FlushAll(IServiceProvider services)
    {
        services.GetService<TracerProvider>()?.ForceFlush(3000);
        services.GetService<MeterProvider>()?.ForceFlush(3000);
        services.GetService<LoggerProvider>()?.ForceFlush(3000);
    }

    // --- the wire ------------------------------------------------------------------------------

    [Fact]
    public async Task Every_signal_goes_over_http_protobuf_to_its_path_with_the_key_even_with_conflicting_otel_settings()
    {
        await using var receiver = await OtlpReceiver.StartAsync();
        // Left over from another backend: must not redirect, re-protocol or re-authenticate us.
        await using var app = await TestApp.StartAsync(To(receiver.Url,
            ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1"), ("OTEL_EXPORTER_OTLP_PROTOCOL", "grpc"),
            ("OTEL_EXPORTER_OTLP_HEADERS", "Authorization=Bearer someone-else")));

        await app.Client.GetAsync("/order/W-1");
        FlushAll(app.App.Services);

        foreach (var path in new[] { "/v1/traces", "/v1/metrics", "/v1/logs" })
        {
            var posts = await receiver.WaitFor(p => p.Path == path);
            var post = Assert.Single(posts.Where(p => p.Path == path).Take(1));
            Assert.Equal("application/x-protobuf", post.ContentType);
            Assert.Equal("Bearer " + TestApp.Key, post.Authorization);
        }
        Assert.Contains(receiver.All, p => p.Path == "/v1/logs" && p.Text.Contains("W-1", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Calling_it_twice_sends_everything_once()
    {
        await using var receiver = await OtlpReceiver.StartAsync();
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Configuration.Sources.Clear();
        builder.Configuration.AddInMemoryCollection(To(receiver.Url));
        builder.AddAMiracleMonitoring();
        builder.AddAMiracleMonitoring(); // e.g. a shared "service defaults" helper and the app
        await using var app = builder.Build();
        app.MapGet("/once-only", () => "ok");
        await app.StartAsync();

        await app.GetTestClient().GetAsync(new Uri("/once-only", UriKind.Relative));
        FlushAll(app.Services);
        await receiver.WaitFor(p => p.Path == "/v1/traces");

        await Task.Delay(500); // a duplicate exporter would upload its copy separately
        Assert.Single(receiver.All, p => p.Path == "/v1/traces" && p.Text.Contains("/once-only", StringComparison.Ordinal));
        Assert.Single(builder.Services, d => d.ServiceType == typeof(AMiracleMonitoringOptions));
    }

    [Fact]
    public async Task Shutdown_with_an_unreachable_endpoint_stays_within_dockers_grace_period()
    {
        // 10.255.255.1 is not routable: connections hang until the export timeout cuts them.
        var app = await TestApp.StartAsync(To("http://10.255.255.1:4318"));
        for (var i = 0; i < 3; i++) await app.Client.GetAsync("/order/S-1");

        var watch = Stopwatch.StartNew();
        await app.DisposeAsync();
        watch.Stop();

        // Three signals x 2 s default timeout; Docker's stop grace is 10 s.
        Assert.True(watch.Elapsed < TimeSpan.FromSeconds(8), $"shutdown took {watch.Elapsed}");
    }

    // --- bad settings never stop the app ----------------------------------------------------------

    [Theory]
    [InlineData("SENTRY_DSN", "not-a-dsn", "SENTRY_DSN")]
    [InlineData("SENTRY_DSN", "https://errors.example.com/42", "SENTRY_DSN")]          // no key in it
    [InlineData("AMIRACLE_TRACE_SAMPLE_RATIO", "0,5", "AMIRACLE_TRACE_SAMPLE_RATIO")]  // decimal comma
    [InlineData("AMIRACLE_TRACE_SAMPLE_RATIO", "1.5", "TraceSampleRatio")]
    [InlineData("AMIRACLE_ENABLED", "maybe", "AMIRACLE_ENABLED")]
    [InlineData("AMIRACLE_INGEST_ENDPOINT", "ingest.example.com", "AMIRACLE_INGEST_ENDPOINT")]
    [InlineData("AMIRACLE_INGEST_ENDPOINT", "https://ingest.example.com/?x=1", "IngestEndpoint")]
    public async Task A_bad_setting_is_reported_as_a_warning_and_the_app_still_starts_and_serves(string name, string value, string mentioned)
    {
        await using var app = await TestApp.StartAsync(new Dictionary<string, string?> { ["AMIRACLE_APP"] = "orders", [name] = value });

        Assert.Equal(HttpStatusCode.OK, (await app.Client.GetAsync("/ok")).StatusCode);
        var warning = Assert.Single(app.Lines.Lines, l => l.Category == "AMiracle.Monitoring" && l.Level == LogLevel.Warning);
        Assert.Contains(mentioned, warning.Message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("1", true)]
    [InlineData("0", false)]
    [InlineData("no", false)]
    [InlineData("YES", true)]
    public void Enabled_accepts_the_usual_spellings(string value, bool expected)
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["AMIRACLE_ENABLED"] = value }).Build();

        Assert.Equal(expected, OptionsResolver.Resolve(config, "Production", "x", null, null).Enabled);
    }

    [Fact]
    public void An_application_name_without_letters_still_gets_an_app_name()
    {
        var o = OptionsResolver.Resolve(new ConfigurationBuilder().Build(), "Production", "___", null, null);

        Assert.Equal("unknown-app", o.App);
    }

    [Fact]
    public async Task Without_a_key_a_non_local_endpoint_is_not_used_and_a_warning_says_why()
    {
        // The key secret failed to mount, but the (non-secret) endpoint did: no anonymous traffic.
        await using var app = await TestApp.StartAsync(new Dictionary<string, string?>
        {
            ["AMIRACLE_APP"] = "orders", ["AMIRACLE_INGEST_ENDPOINT"] = "https://ingest.example.com",
        });

        Assert.Null(app.App.Services.GetService<TracerProvider>());
        Assert.Contains(app.Lines.Lines, l => l.Level == LogLevel.Warning && l.Message.Contains("AMIRACLE_INGEST_KEY is not", StringComparison.Ordinal));
    }

    // --- what GlitchTip receives -------------------------------------------------------------------

    [Fact]
    public async Task The_sentry_event_carries_no_client_ip_credentials_host_name_or_tagged_personal_data()
    {
        await using var app = await TestApp.StartAsync(To(TestApp.DeadEndpoint, ("SENTRY_DSN", TestApp.Dsn)));
        using var req = new HttpRequestMessage(HttpMethod.Get, "/boom?email=carol@example.com&token=qs-secret-7&page=3");
        req.Headers.Add("X-Forwarded-For", "203.0.113.9");
        req.Headers.Add("Authorization", "Bearer header-secret-7");
        req.Headers.Add("Cookie", "session=cookie-secret-7");

        await Assert.ThrowsAsync<InvalidOperationException>(() => app.Client.SendAsync(req));

        var ev = Assert.Single(await app.SentryTransport.WaitForAsync(e => e.Contains("boom in a request", StringComparison.Ordinal)),
            e => e.Contains("boom in a request", StringComparison.Ordinal));
        foreach (var leaked in new[] { "carol@example.com", "qs-secret-7", "203.0.113.9", "header-secret-7", "cookie-secret-7", Environment.MachineName })
        {
            var at = ev.IndexOf(leaked, StringComparison.OrdinalIgnoreCase);
            Assert.True(at < 0, $"'{leaked}' leaked here: ...{ev[Math.Max(0, at - 160)..Math.Min(ev.Length, at + 40)]}...");
        }
        Assert.Contains("page=3", ev, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Glitchtips_own_trace_context_is_the_opentelemetry_trace()
    {
        await using var app = await TestApp.StartAsync(To(TestApp.DeadEndpoint, ("SENTRY_DSN", TestApp.Dsn)));

        await Assert.ThrowsAsync<InvalidOperationException>(() => app.Client.GetAsync("/boom"));

        var span = Assert.Single(app.ExportedSpans, s => s.DisplayName.Contains("/boom", StringComparison.Ordinal));
        var ev = Assert.Single(await app.SentryTransport.WaitForAsync(e => e.Contains("boom in a request", StringComparison.Ordinal)),
            e => e.Contains("boom in a request", StringComparison.Ordinal));
        var traceId = span.TraceId.ToHexString();
        // Twice at least: the tag and the event's trace context (and the envelope header).
        Assert.True(ev.Split(traceId).Length - 1 >= 2, "the OpenTelemetry trace id is not GlitchTip's trace context");
    }

    [Fact]
    public async Task Outgoing_calls_carry_no_sentry_trace_or_baggage_headers()
    {
        await using var receiver = await OtlpReceiver.StartAsync();
        await using var app = await TestApp.StartAsync(To(TestApp.DeadEndpoint, ("SENTRY_DSN", TestApp.Dsn)));
        var http = app.App.Services.GetRequiredService<IHttpClientFactory>().CreateClient();
        using var outgoing = new HttpRequestMessage(HttpMethod.Post, receiver.Url + "/third-party");

        var seen = new List<string>();
        await http.SendAsync(outgoing);
        foreach (var h in outgoing.Headers) seen.Add(h.Key);

        Assert.DoesNotContain("sentry-trace", seen, StringComparer.OrdinalIgnoreCase);
        Assert.DoesNotContain("baggage", seen, StringComparer.OrdinalIgnoreCase);
    }

    // --- worker services ------------------------------------------------------------------------------

    [Fact]
    public async Task A_worker_service_gets_the_same_sentry_settings_trace_tag_and_scrubbing()
    {
        var transport = new FakeSentryTransport();
        var hookRan = false;
        var builder = Host.CreateApplicationBuilder(new HostApplicationBuilderSettings { EnvironmentName = "Production", ApplicationName = "Contoso.Worker" });
        builder.Configuration.Sources.Clear();
        builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["AMIRACLE_APP"] = "billing-worker", ["SENTRY_DSN"] = TestApp.Dsn, ["AMIRACLE_RELEASE"] = "w-1",
        });
        builder.AddAMiracleMonitoring(o => o.ConfigureSentry += s => { s.Transport = transport; hookRan = true; });
        using var host = builder.Build();
        await host.StartAsync();

        using var source = new ActivitySource("worker-test");
        using var listener = new ActivityListener
        {
            ShouldListenTo = s => s.Name == "worker-test",
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded,
        };
        ActivitySource.AddActivityListener(listener);
        string traceId;
        using (var activity = source.StartActivity("job"))
        {
            traceId = activity!.TraceId.ToHexString();
            host.Services.GetRequiredService<ILogger<RobustnessTests>>()
                .LogError(new InvalidOperationException("job failed for dave@example.com"), "Job {JobId} failed", 42);
        }

        var ev = Assert.Single(await transport.WaitForAsync(e => e.Contains("job failed", StringComparison.Ordinal)),
            e => e.Contains("job failed", StringComparison.Ordinal));
        Assert.True(hookRan, "ConfigureSentry did not run for a worker");
        Assert.Contains($"\"otel.trace_id\":\"{traceId}\"", ev, StringComparison.Ordinal);
        Assert.Contains("\"app\":\"billing-worker\"", ev, StringComparison.Ordinal);
        Assert.Contains("\"release\":\"w-1\"", ev, StringComparison.Ordinal);
        Assert.DoesNotContain("dave@example.com", ev, StringComparison.Ordinal);
        await host.StopAsync();
    }
}

