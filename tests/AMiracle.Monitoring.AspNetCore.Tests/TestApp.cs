using System.Collections.Concurrent;
using System.Diagnostics;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using OpenTelemetry;
using OpenTelemetry.Logs;
using OpenTelemetry.Trace;
using Sentry;
using Sentry.Extensibility;
using Sentry.Protocol.Envelopes;

[assembly: CollectionBehavior(DisableTestParallelization = true)] // the Sentry SDK keeps global state

namespace AMiracle.Monitoring.AspNetCore.Tests;

/// <summary>
/// A minimal ASP.NET Core app on a test server with the package added, capturing what it
/// emits: spans and log records through OpenTelemetry's in-memory exporters, Sentry
/// envelopes through a fake transport, and the app's own log lines.
/// </summary>
public sealed class TestApp : IAsyncDisposable
{
    // Unreachable on purpose: the real OTLP exporters must fail quietly in tests.
    public const string DeadEndpoint = "http://127.0.0.1:9";
    public const string Key = "amk_srv_testKeyThatMustNeverBeLogged0001";
    public const string Dsn = "https://0123456789abcdef0123456789abcdef@errors.example.com/42";

    public WebApplication App { get; }
    public HttpClient Client { get; }

    TestApp(WebApplication app)
    {
        App = app;
        Client = app.GetTestClient();
    }

    public static async Task<TestApp> StartAsync(
        IDictionary<string, string?>? config = null,
        Action<AMiracleMonitoringOptions>? configure = null,
        string environment = "Production")
    {
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            EnvironmentName = environment,
            ApplicationName = "Contoso.Orders.Api",
        });
        builder.WebHost.UseTestServer();
        builder.Configuration.Sources.Clear(); // only what the test gives, never this machine's environment
        builder.Configuration.AddInMemoryCollection(config ?? new Dictionary<string, string?>());

        var spans = new List<Activity>();
        var logs = new List<LogRecord>();
        var transport = new FakeSentryTransport();
        var appLog = new CapturingLoggerProvider();
        builder.Logging.AddProvider(appLog);
        builder.Services.AddHttpClient();

        builder.AddAMiracleMonitoring(o =>
        {
            o.ExportTimeout = TimeSpan.FromMilliseconds(300); // the endpoint is dead on purpose; keep tests quick
            configure?.Invoke(o);
            o.ConfigureSentry += s => s.Transport = transport;
        });

        // Test-only exporters, next to the package's real (unreachable) OTLP exporters.
        builder.Services.ConfigureOpenTelemetryTracerProvider(t => t.AddInMemoryExporter(spans));
        builder.Services.ConfigureOpenTelemetryLoggerProvider(l => l.AddInMemoryExporter(logs));

        var app = builder.Build();
        app.MapGet("/ok", () => "ok");
        app.MapGet("/order/{id}", (string id, ILogger<TestApp> log) =>
        {
            log.LogInformation("Order {OrderId} shipped to {Country}", id, "AM");
            return Results.Ok(Activity.Current?.TraceId.ToString());
        });
        app.MapGet("/boom", (HttpContext _) => throw new InvalidOperationException("boom in a request"));
        app.MapGet("/login", (ILogger<TestApp> log) =>
        {
            log.LogInformation("Login for {User} with {UserPassword}", "bob", "hunter2-in-a-template");
            return "ok";
        });
        app.MapGet("/boom-after-pii", (ILogger<TestApp> log) =>
        {
            log.LogInformation("Signing in {Email} with {Auth}", "jane.doe@example.com", "Bearer leaked-in-a-log-0009");
            throw new InvalidOperationException("payment failed for jane.doe@example.com");
        });
        // Review round 2: each value below must never leave the process.
        app.MapGet("/dup", (ILogger<TestApp> log) =>
        {
            log.LogWarning("Token {Token} then {Token} for {Amount:F1}", "DUPTOKEN-first-1", "DUPTOKEN-second-2", 3.14159);
            return "ok";
        });
        app.MapGet("/leaky/{**rest}", (string rest, ILogger<TestApp> log) =>
        {
            log.LogInformation("User {UserPassword} logged in", "CRUMBPW-secret-4");
            log.LogInformation("Refreshing {AccessToken}", new Secretish("CRUMBTOKEN-secret-5"));
            log.LogInformation("Charge for {Customer}", new { Email = "anon-mail@example.com", Password = "ANONPW-secret-9" });
            log.LogError("Login for {UserPassword} with {ApiKey} failed", new Secretish("OBJPW-secret-2"), new Secretish("OBJKEY-secret-3"));
            var ex = new InvalidOperationException("leaky failed");
            ex.Data["password"] = "DATAPW-secret-1";
            ex.Data["note"] = "data-mail@example.com";
            throw ex;
        });
        await app.StartAsync();

        var test = new TestApp(app);
        test._spans = spans;
        test._logs = logs;
        test._transport = transport;
        test._appLog = appLog;
        return test;
    }

    List<Activity> _spans = [];
    List<LogRecord> _logs = [];
    FakeSentryTransport _transport = new();
    CapturingLoggerProvider _appLog = new();

    public IReadOnlyList<Activity> ExportedSpans { get { Flush(); lock (_spans) return [.. _spans]; } }
    public IReadOnlyList<LogRecord> ExportedLogs { get { Flush(); lock (_logs) return [.. _logs]; } }
    public FakeSentryTransport SentryTransport => _transport;
    public CapturingLoggerProvider Lines => _appLog;

    void Flush()
    {
        App.Services.GetService<TracerProvider>()?.ForceFlush(2000);
        App.Services.GetService<LoggerProvider>()?.ForceFlush(2000);
    }

    public async ValueTask DisposeAsync()
    {
        Client.Dispose();
        await App.StopAsync();
        await App.DisposeAsync();
    }
}

/// <summary>A non-string value whose text is a secret (a SecureString-like wrapper, a key object).</summary>
public sealed record Secretish(string Value)
{
    public override string ToString() => Value;
}

public sealed class FakeSentryTransport : ITransport
{
    readonly ConcurrentQueue<string> _envelopes = new();

    public async Task SendEnvelopeAsync(Envelope envelope, CancellationToken cancellationToken = default)
    {
        using var stream = new MemoryStream();
        await envelope.SerializeAsync(stream, null, cancellationToken);
        _envelopes.Enqueue(System.Text.Encoding.UTF8.GetString(stream.ToArray()));
    }

    /// <summary>Serialized envelopes seen so far, waiting briefly for Sentry's background worker.</summary>
    public async Task<IReadOnlyList<string>> WaitForAsync(Func<string, bool> match, int timeoutMs = 5000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline && !_envelopes.Any(match))
        {
            await SentrySdk.FlushAsync(TimeSpan.FromMilliseconds(200));
            await Task.Delay(50);
        }
        return [.. _envelopes];
    }
}

public sealed class CapturingLoggerProvider : ILoggerProvider
{
    readonly ConcurrentQueue<(string Category, LogLevel Level, string Message)> _lines = new();

    public IReadOnlyList<(string Category, LogLevel Level, string Message)> Lines => [.. _lines];

    public ILogger CreateLogger(string categoryName) => new Logger(categoryName, _lines);

    public void Dispose() { }

    sealed class Logger(string category, ConcurrentQueue<(string, LogLevel, string)> lines) : ILogger
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
            lines.Enqueue((category, logLevel, formatter(state, exception) + (exception is null ? "" : " | " + exception)));
    }
}
