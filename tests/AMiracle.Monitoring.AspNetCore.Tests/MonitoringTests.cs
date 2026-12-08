using System.Net;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using OpenTelemetry;
using OpenTelemetry.Exporter;
using OpenTelemetry.Logs;
using OpenTelemetry.Metrics;
using OpenTelemetry.Trace;

namespace AMiracle.Monitoring.AspNetCore.Tests;

public class MonitoringTests
{
    static Dictionary<string, string?> Gate(params (string Key, string? Value)[] extra)
    {
        var d = new Dictionary<string, string?>
        {
            ["AMIRACLE_APP"] = "orders",
            ["AMIRACLE_ENV"] = "production",
            ["AMIRACLE_INGEST_KEY"] = TestApp.Key,
            ["AMIRACLE_INGEST_ENDPOINT"] = TestApp.DeadEndpoint,
        };
        foreach (var (k, v) in extra) d[k] = v;
        return d;
    }

    /// <summary>
    /// The in-memory test server rethrows an unhandled exception to the client (a real
    /// server answers 500). Sentry has captured it by then, which is what is tested.
    /// </summary>
    static async Task Boom(TestApp app) =>
        await Assert.ThrowsAsync<InvalidOperationException>(() => app.Client.GetAsync("/boom"));

    // --- options -----------------------------------------------------------------------

    [Fact]
    public void Code_wins_over_the_config_section_which_wins_over_environment_variables()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["AMIRACLE_APP"] = "from-env", ["AMIRACLE_ENV"] = "from-env", ["AMIRACLE_RELEASE"] = "from-env",
            ["AMiracleMonitoring:Env"] = "from-section", ["AMiracleMonitoring:Release"] = "from-section",
        }).Build();

        var o = OptionsResolver.Resolve(config, "Production", "Contoso.Api", typeof(MonitoringTests).Assembly, o => o.Release = "from-code");

        Assert.Equal("from-env", o.App);
        Assert.Equal("from-section", o.Env);
        Assert.Equal("from-code", o.Release);
    }

    [Fact]
    public void Every_option_is_read_from_its_environment_variable()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["AMIRACLE_APP"] = "orders", ["AMIRACLE_ENV"] = "staging", ["AMIRACLE_RELEASE"] = "abc1234",
            ["AMIRACLE_INGEST_KEY"] = TestApp.Key, ["AMIRACLE_INGEST_ENDPOINT"] = "https://ingest.example.com",
            ["SENTRY_DSN"] = TestApp.Dsn, ["AMIRACLE_TRACE_SAMPLE_RATIO"] = "0.25", ["AMIRACLE_ENABLED"] = "false",
        }).Build();

        var o = OptionsResolver.Resolve(config, "Production", "Contoso.Api", typeof(MonitoringTests).Assembly, null);

        Assert.Equal(("orders", "staging", "abc1234"), (o.App, o.Env, o.Release));
        Assert.Equal(TestApp.Key, o.IngestKey);
        Assert.Equal(new Uri("https://ingest.example.com"), o.IngestEndpoint);
        Assert.Equal(TestApp.Dsn, o.SentryDsn);
        Assert.Equal(0.25, o.TraceSampleRatio);
        Assert.False(o.Enabled);
    }

    [Fact]
    public void Without_settings_app_env_and_release_come_from_the_host()
    {
        var o = OptionsResolver.Resolve(new ConfigurationBuilder().Build(), "Staging", "Contoso.Orders.Api",
            typeof(MonitoringTests).Assembly, null);

        Assert.Equal("contoso-orders-api", o.App);
        Assert.Equal("staging", o.Env);
        Assert.False(string.IsNullOrEmpty(o.Release)); // the entry assembly's informational version
        Assert.Equal(1.0, o.TraceSampleRatio);
    }

    [Theory]
    [InlineData("1.5")]
    [InlineData("-0.1")]
    [InlineData("lots")]
    public void An_invalid_sample_ratio_falls_back_to_sampling_everything_with_a_warning(string value)
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["AMIRACLE_TRACE_SAMPLE_RATIO"] = value }).Build();

        var o = OptionsResolver.Resolve(config, "Production", "x", typeof(MonitoringTests).Assembly, null);

        Assert.Equal(1.0, o.TraceSampleRatio);
        Assert.Single(o.Warnings);
    }

    [Fact]
    public void The_options_never_print_the_key()
    {
        var o = new AMiracleMonitoringOptions { IngestKey = TestApp.Key, App = "orders" };

        Assert.DoesNotContain(TestApp.Key, o.ToString(), StringComparison.Ordinal);
    }

    // --- inert mode ------------------------------------------------------------------------

    [Fact]
    public async Task Without_a_key_or_endpoint_nothing_is_registered_and_one_line_says_so()
    {
        await using var app = await TestApp.StartAsync();

        Assert.Null(app.App.Services.GetService<TracerProvider>());
        Assert.Null(app.App.Services.GetService<MeterProvider>());
        Assert.Equal(HttpStatusCode.OK, (await app.Client.GetAsync("/ok")).StatusCode);
        var line = Assert.Single(app.Lines.Lines, l => l.Category == "AMiracle.Monitoring");
        Assert.Equal(LogLevel.Information, line.Level);
        Assert.Contains("not exported", line.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Enabled_false_is_inert_even_with_a_key()
    {
        await using var app = await TestApp.StartAsync(Gate(("AMIRACLE_ENABLED", "false")));

        Assert.Null(app.App.Services.GetService<TracerProvider>());
    }

    // --- exporting --------------------------------------------------------------------------

    [Fact]
    public async Task Exporters_use_otlp_http_protobuf_with_the_bearer_key_on_each_signal_path()
    {
        await using var app = await TestApp.StartAsync(Gate());
        var monitor = app.App.Services.GetRequiredService<IOptionsMonitor<OtlpExporterOptions>>();

        foreach (var (name, path) in new[] { (Signals.Traces, "/v1/traces"), (Signals.Metrics, "/v1/metrics"), (Signals.Logs, "/v1/logs") })
        {
            var o = monitor.Get(name);
            Assert.Equal(OtlpExportProtocol.HttpProtobuf, o.Protocol); // the .NET default is gRPC, which the gate does not speak
            Assert.Equal(TestApp.DeadEndpoint + path, o.Endpoint.ToString());
            Assert.Equal("Authorization=Bearer " + TestApp.Key, o.Headers);
            Assert.True(o.TimeoutMilliseconds <= 10_000);
        }
    }

    [Fact]
    public async Task Spans_carry_app_env_release_and_the_semantic_convention_names()
    {
        await using var app = await TestApp.StartAsync(Gate(("AMIRACLE_RELEASE", "abc1234")));

        await app.Client.GetAsync("/ok");

        var span = Assert.Single(app.ExportedSpans, s => s.DisplayName.Contains("/ok", StringComparison.Ordinal));
        Assert.NotNull(span);
        var resource = app.App.Services.GetRequiredService<TracerProvider>().GetResource().Attributes.ToDictionary(a => a.Key, a => a.Value?.ToString());
        Assert.Equal("orders", resource["app"]);
        Assert.Equal("production", resource["env"]);
        Assert.Equal("abc1234", resource["release"]);
        Assert.Equal("production", resource["deployment.environment.name"]);
        Assert.Equal("abc1234", resource["service.version"]);
        Assert.Equal("orders", resource["service.name"]); // default; client-owned, not identity
    }

    [Fact]
    public async Task Sampling_is_parent_based_and_uses_the_configured_ratio()
    {
        await using var none = await TestApp.StartAsync(Gate(("AMIRACLE_TRACE_SAMPLE_RATIO", "0")));
        await none.Client.GetAsync("/ok");
        Assert.Empty(none.ExportedSpans); // ratio 0: a new trace is never sampled

        // ...but a request whose caller already sampled the trace continues it (parent-based).
        using var req = new HttpRequestMessage(HttpMethod.Get, "/ok");
        req.Headers.Add("traceparent", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
        await none.Client.SendAsync(req);
        var continued = Assert.Single(none.ExportedSpans);
        Assert.Equal("4bf92f3577b34da6a3ce929d0e0e4736", continued.TraceId.ToString());
    }

    [Fact]
    public async Task A_structured_log_keeps_its_template_properties_and_trace_id()
    {
        await using var app = await TestApp.StartAsync(Gate());

        var traceId = await (await app.Client.GetAsync("/order/A-17")).Content.ReadAsStringAsync();

        var record = Assert.Single(app.ExportedLogs, l => l.Attributes?.Any(a => a.Key == "OrderId") == true);
        var attributes = record.Attributes!.ToDictionary(a => a.Key, a => a.Value?.ToString());
        Assert.Equal("A-17", attributes["OrderId"]);
        Assert.Equal("AM", attributes["Country"]);
        Assert.Equal("Order {OrderId} shipped to {Country}", attributes["{OriginalFormat}"]);
        Assert.Equal("Order A-17 shipped to AM", record.FormattedMessage);
        Assert.Equal(traceId.Trim('"'), record.TraceId.ToString());
    }

    [Fact]
    public async Task A_credential_named_property_is_masked_in_its_attribute_and_in_the_formatted_message()
    {
        // Found by the conformance suite: the Collector masks the attribute by name, but the
        // formatted message already contains the value, and only the SDK knows where it came from.
        await using var app = await TestApp.StartAsync(Gate());

        await app.Client.GetAsync("/login");

        var record = Assert.Single(app.ExportedLogs, l => l.Attributes?.Any(a => a.Key == "UserPassword") == true);
        var attributes = record.Attributes!.ToDictionary(a => a.Key, a => a.Value?.ToString());
        Assert.Equal("****", attributes["UserPassword"]);
        Assert.Equal("bob", attributes["User"]);
        Assert.Equal("Login for bob with ****", record.FormattedMessage);
    }

    [Fact]
    public async Task Log_export_can_be_switched_off_when_serilog_exports_instead()
    {
        await using var app = await TestApp.StartAsync(Gate(), o => o.ExportLogs = false);
        var monitor = app.App.Services.GetRequiredService<IOptionsMonitor<OtlpExporterOptions>>();

        await app.Client.GetAsync("/order/A-18");

        // Traces still export; the OTLP log exporter was never configured.
        Assert.NotEmpty(app.ExportedSpans);
        Assert.Equal(new OtlpExporterOptions().Endpoint, monitor.Get(Signals.Logs).Endpoint);
    }

    [Fact]
    public async Task The_key_never_appears_in_the_apps_logs()
    {
        await using var app = await TestApp.StartAsync(Gate(("SENTRY_DSN", TestApp.Dsn)));
        await app.Client.GetAsync("/ok");
        await Boom(app);
        app.App.Services.GetRequiredService<TracerProvider>().ForceFlush(3000);

        Assert.All(app.Lines.Lines, l => Assert.DoesNotContain(TestApp.Key, l.Message, StringComparison.Ordinal));
        Assert.Contains(app.Lines.Lines, l => l.Category == "AMiracle.Monitoring" && l.Message.Contains("orders/production", StringComparison.Ordinal));
    }

    [Fact]
    public async Task With_only_an_endpoint_it_exports_without_credentials_for_local_development()
    {
        // Spec D11: the standalone Aspire dashboard as the local OTLP target, no key, no stack.
        await using var app = await TestApp.StartAsync(new Dictionary<string, string?> { ["AMIRACLE_INGEST_ENDPOINT"] = "http://localhost:4318" });

        var o = app.App.Services.GetRequiredService<IOptionsMonitor<OtlpExporterOptions>>().Get(Signals.Traces);
        Assert.Equal("http://localhost:4318/v1/traces", o.Endpoint.ToString());
        Assert.True(string.IsNullOrEmpty(o.Headers));
    }

    // --- exceptions --------------------------------------------------------------------------

    [Fact]
    public async Task An_exception_in_a_request_reaches_sentry_with_the_trace_id_release_and_environment()
    {
        await using var app = await TestApp.StartAsync(Gate(("SENTRY_DSN", TestApp.Dsn), ("AMIRACLE_RELEASE", "abc1234")));

        await Boom(app);
        var span = Assert.Single(app.ExportedSpans, s => s.DisplayName.Contains("/boom", StringComparison.Ordinal));

        var envelopes = await app.SentryTransport.WaitForAsync(e => e.Contains("boom in a request", StringComparison.Ordinal));
        var ev = Assert.Single(envelopes, e => e.Contains("boom in a request", StringComparison.Ordinal));
        Assert.Contains($"\"otel.trace_id\":\"{span.TraceId}\"", ev, StringComparison.Ordinal);
        Assert.Contains("\"release\":\"abc1234\"", ev, StringComparison.Ordinal);
        Assert.Contains("\"environment\":\"production\"", ev, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Sensitive_query_parameters_are_masked_in_the_sentry_event()
    {
        // Found by the conformance suite: SendDefaultPii=false still forwards the query string.
        await using var app = await TestApp.StartAsync(Gate(("SENTRY_DSN", TestApp.Dsn)));

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            app.Client.GetAsync("/boom?page=2&password=hunter2-q&access_token=tok-q&apiKey=key-q&client_secret=sec-q"));

        var ev = Assert.Single(await app.SentryTransport.WaitForAsync(e => e.Contains("boom in a request", StringComparison.Ordinal)),
            e => e.Contains("boom in a request", StringComparison.Ordinal));
        foreach (var secret in new[] { "hunter2-q", "tok-q", "key-q", "sec-q" })
        {
            var at = ev.IndexOf(secret, StringComparison.Ordinal);
            Assert.True(at < 0, $"'{secret}' leaked here: ...{ev[Math.Max(0, at - 200)..Math.Min(ev.Length, at + 40)]}...");
        }
        Assert.Contains("page=2", ev, StringComparison.Ordinal); // the rest of the query survives
    }

    [Fact]
    public async Task Personal_data_in_logged_breadcrumbs_and_exception_messages_is_masked()
    {
        // Breadcrumbs (recent log lines) and the exception go to GlitchTip directly, not through the Collector.
        await using var app = await TestApp.StartAsync(Gate(("SENTRY_DSN", TestApp.Dsn)));

        await Assert.ThrowsAsync<InvalidOperationException>(() => app.Client.GetAsync("/boom-after-pii"));

        var ev = Assert.Single(await app.SentryTransport.WaitForAsync(e => e.Contains("payment failed", StringComparison.Ordinal)),
            e => e.Contains("payment failed", StringComparison.Ordinal));
        foreach (var secret in new[] { "jane.doe@example.com", "leaked-in-a-log-0009" })
        {
            var at = ev.IndexOf(secret, StringComparison.Ordinal);
            Assert.True(at < 0, $"'{secret}' leaked here: ...{ev[Math.Max(0, at - 200)..Math.Min(ev.Length, at + 40)]}...");
        }
        Assert.Contains("Signing in", ev, StringComparison.Ordinal); // the breadcrumb is still there, masked
    }

    [Fact]
    public async Task Sentry_never_sends_default_pii()
    {
        await using var app = await TestApp.StartAsync(Gate(("SENTRY_DSN", TestApp.Dsn)));

        var sentry = app.App.Services.GetRequiredService<IOptions<Sentry.AspNetCore.SentryAspNetCoreOptions>>().Value;
        Assert.False(sentry.SendDefaultPii);
    }

    [Fact]
    public async Task Without_a_dsn_sentry_is_not_initialised()
    {
        await using var app = await TestApp.StartAsync(Gate());

        await Boom(app);

        Assert.Empty(await app.SentryTransport.WaitForAsync(_ => true, timeoutMs: 500));
    }
}
