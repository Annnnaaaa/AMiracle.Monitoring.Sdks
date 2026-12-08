using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using OpenTelemetry.Logs;
using Serilog;

namespace AMiracle.Monitoring.AspNetCore.Tests;

/// <summary>
/// The Serilog add-on against a real OTLP/HTTP receiver: the sink sends with its own
/// HTTP client, so a local listener stands in for the ingest gate.
/// </summary>
public sealed class SerilogTests : IAsyncDisposable
{
    sealed record Received(string Path, string? Authorization, string? ContentType, byte[] Body);

    readonly ConcurrentQueue<Received> _received = new();
    readonly WebApplication _receiver;
    readonly string _receiverUrl;

    public SerilogTests()
    {
        var b = WebApplication.CreateSlimBuilder();
        b.WebHost.UseUrls("http://127.0.0.1:0");
        _receiver = b.Build();
        _receiver.MapPost("/{**path}", async (HttpContext ctx) =>
        {
            using var ms = new MemoryStream();
            await ctx.Request.Body.CopyToAsync(ms);
            _received.Enqueue(new Received(ctx.Request.Path, ctx.Request.Headers.Authorization, ctx.Request.ContentType, ms.ToArray()));
            return Results.Ok();
        });
        _receiver.StartAsync().GetAwaiter().GetResult();
        _receiverUrl = _receiver.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
    }

    public async ValueTask DisposeAsync() => await _receiver.DisposeAsync();

    [Fact]
    public async Task Serilog_events_reach_the_logs_path_with_the_key_template_properties_and_trace_id()
    {
        var otelLogs = new List<LogRecord>();
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Production", ApplicationName = "Contoso.Api" });
        builder.WebHost.UseTestServer();
        builder.Configuration.Sources.Clear();
        builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["AMIRACLE_APP"] = "orders", ["AMIRACLE_ENV"] = "production",
            ["AMIRACLE_INGEST_KEY"] = TestApp.Key, ["AMIRACLE_INGEST_ENDPOINT"] = _receiverUrl,
        });
        builder.AddAMiracleMonitoring(); // ExportLogs left on: Serilog replacing the logger factory must still prevent doubles
        builder.Services.ConfigureOpenTelemetryLoggerProvider(l => l.AddInMemoryExporter(otelLogs));
        builder.Services.AddSerilog((services, log) => log.WriteTo.AMiracleMonitoring(services));

        await using var app = builder.Build();
        string? traceId = null;
        app.MapGet("/order/{id}", (string id, ILogger<SerilogTests> log) =>
        {
            traceId = Activity.Current?.TraceId.ToString();
            log.LogInformation("Order {OrderId} shipped to {Country}", id, "AM");
            return "ok";
        });
        await app.StartAsync();
        await app.GetTestClient().GetAsync("/order/A-17");
        await app.StopAsync();
        await Serilog.Log.CloseAndFlushAsync();
        (app.Services as IDisposable)?.Dispose(); // flushes the sink

        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (_received.IsEmpty && DateTime.UtcNow < deadline) await Task.Delay(100);

        var post = Assert.Single(_received, r => r.Path == "/v1/logs" && Encoding.UTF8.GetString(r.Body).Contains("A-17", StringComparison.Ordinal));
        Assert.Equal("Bearer " + TestApp.Key, post.Authorization);
        Assert.Equal("application/x-protobuf", post.ContentType);
        var text = Encoding.UTF8.GetString(post.Body);
        Assert.Contains("Order {OrderId} shipped to {Country}", text, StringComparison.Ordinal);
        Assert.Contains("OrderId", text, StringComparison.Ordinal);
        Assert.Contains("orders", text, StringComparison.Ordinal);
        Assert.NotNull(traceId);
        var traceBytes = Convert.FromHexString(traceId);
        Assert.True(post.Body.AsSpan().IndexOf(traceBytes) >= 0, "the record carries the request's trace id");

        // Not exported twice: Serilog owns logging, so the ILogger-based OTLP path saw nothing.
        Assert.DoesNotContain(otelLogs, l => l.FormattedMessage?.Contains("A-17", StringComparison.Ordinal) == true);
    }

    [Fact]
    public async Task Without_an_endpoint_the_sink_writes_nothing()
    {
        var options = new AMiracleMonitoringOptions { App = "orders", Env = "production" };

        using (var log = new LoggerConfiguration().WriteTo.AMiracleMonitoring(options).CreateLogger())
            log.Information("nothing to send");   // disposing flushes anything a sink had buffered
        await Task.Delay(2500);                    // and past the 2 s batching interval

        Assert.Empty(_received);
    }

    [Fact]
    public async Task Credential_named_properties_are_masked_in_what_serilog_sends_but_not_in_other_sinks()
    {
        var options = new AMiracleMonitoringOptions { App = "orders", Env = "production", IngestKey = TestApp.Key, IngestEndpoint = new Uri(_receiverUrl) };
        var other = new List<Serilog.Events.LogEvent>();
        using (var log = new LoggerConfiguration()
                   .WriteTo.AMiracleMonitoring(options)
                   .WriteTo.Sink(new ListSink(other))
                   .CreateLogger())
            log.Information("Login for {User} with {UserPassword}", "bob", "hunter2-serilog-0042");

        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (_received.IsEmpty && DateTime.UtcNow < deadline) await Task.Delay(100);

        var post = Assert.Single(_received, r => Encoding.UTF8.GetString(r.Body).Contains("Login for", StringComparison.Ordinal));
        Assert.DoesNotContain("hunter2-serilog-0042", Encoding.UTF8.GetString(post.Body), StringComparison.Ordinal);
        // Only our copy is masked: the app's own sinks are untouched.
        Assert.Equal("\"hunter2-serilog-0042\"", Assert.Single(other).Properties["UserPassword"].ToString());
    }

    sealed class ListSink(List<Serilog.Events.LogEvent> events) : Serilog.Core.ILogEventSink
    {
        public void Emit(Serilog.Events.LogEvent logEvent) => events.Add(logEvent);
    }

    [Fact]
    public async Task Otel_environment_variables_cannot_redirect_the_serilog_sink()
    {
        // Left over from another backend, or injected by an Aspire AppHost.
        var saved = new[] { "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_PROTOCOL", "OTEL_EXPORTER_OTLP_HEADERS" }
            .ToDictionary(n => n, Environment.GetEnvironmentVariable);
        Environment.SetEnvironmentVariable("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1");
        Environment.SetEnvironmentVariable("OTEL_EXPORTER_OTLP_PROTOCOL", "grpc");
        Environment.SetEnvironmentVariable("OTEL_EXPORTER_OTLP_HEADERS", "Authorization=Bearer someone-else");
        try
        {
            var options = new AMiracleMonitoringOptions { App = "orders", Env = "production", IngestKey = TestApp.Key, IngestEndpoint = new Uri(_receiverUrl) };
            using (var log = new LoggerConfiguration().WriteTo.AMiracleMonitoring(options).CreateLogger())
                log.Information("Routed {Where}", "to-our-endpoint");

            var deadline = DateTime.UtcNow.AddSeconds(10);
            while (_received.IsEmpty && DateTime.UtcNow < deadline) await Task.Delay(100);

            var post = Assert.Single(_received, r => Encoding.UTF8.GetString(r.Body).Contains("to-our-endpoint", StringComparison.Ordinal));
            Assert.Equal("/v1/logs", post.Path);
            Assert.Equal("Bearer " + TestApp.Key, post.Authorization);
        }
        finally
        {
            foreach (var (k, v) in saved) Environment.SetEnvironmentVariable(k, v);
        }
    }
}
