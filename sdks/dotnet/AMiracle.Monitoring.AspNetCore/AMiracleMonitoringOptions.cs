using Sentry;

namespace AMiracle.Monitoring;

/// <summary>
/// Settings for <see cref="Microsoft.Extensions.Hosting.AMiracleMonitoringExtensions.AddAMiracleMonitoring"/>. Read, least
/// specific first: the <c>AMIRACLE_*</c> and <c>SENTRY_DSN</c> environment variables, then the
/// <c>AMiracleMonitoring</c> configuration section, then code. The most specific wins.
/// </summary>
public sealed class AMiracleMonitoringOptions
{
    /// <summary>The app's registry name (<c>AMIRACLE_APP</c>). Defaults to the host's application name, kebab-cased.</summary>
    public string? App { get; set; }

    /// <summary>Environment (<c>AMIRACLE_ENV</c>). Defaults to the host environment, lowercased.</summary>
    public string? Env { get; set; }

    /// <summary>Release (<c>AMIRACLE_RELEASE</c>, normally the image's git SHA). Defaults to the entry assembly's informational version.</summary>
    public string? Release { get; set; }

    /// <summary>Server ingest key (<c>AMIRACLE_INGEST_KEY</c>). Never logged.</summary>
    public string? IngestKey { get; set; }

    /// <summary>Base OTLP/HTTP address (<c>AMIRACLE_INGEST_ENDPOINT</c>), e.g. https://ingest.example.com; the signal paths are appended.</summary>
    public Uri? IngestEndpoint { get; set; }

    /// <summary>GlitchTip DSN (<c>SENTRY_DSN</c>). Without it, exceptions are not sent anywhere.</summary>
    public string? SentryDsn { get; set; }

    /// <summary>
    /// Head-based trace sampling, 0 to 1 (<c>AMIRACLE_TRACE_SAMPLE_RATIO</c>, default 1 = every trace).
    /// Parent-based: a request continues its caller's decision. Below 1, errored and slow
    /// traces are NOT force-kept (the platform does no tail sampling; ADR 0001).
    /// </summary>
    public double TraceSampleRatio { get; set; } = 1.0;

    /// <summary>Master switch (<c>AMIRACLE_ENABLED</c>). False turns everything off, Sentry included.</summary>
    public bool Enabled { get; set; } = true;

    /// <summary>
    /// Export <c>ILogger</c> logs over OTLP (default true). Set false when Serilog exports them
    /// instead (the AMiracle.Monitoring.Serilog package), so nothing is sent twice.
    /// </summary>
    public bool ExportLogs { get; set; } = true;

    /// <summary>
    /// How long one export may take (100 ms to 30 s, default 2 s). Short on purpose: at shutdown
    /// the three signals flush one after another, so a dead endpoint costs at most about 3x this,
    /// inside Docker's default 10 s stop grace period.
    /// </summary>
    public TimeSpan ExportTimeout { get; set; } = TimeSpan.FromSeconds(2);

    /// <summary>
    /// Runs after the package's own Sentry settings, in web apps and worker services alike.
    /// Leave the scrubbing hooks in place: exceptions reach GlitchTip without passing the Collector.
    /// </summary>
    public Action<SentryOptions>? ConfigureSentry { get; set; }

    /// <summary>Problems found in the settings; each is logged once at startup as a warning.</summary>
    internal IReadOnlyList<string> Warnings { get; set; } = [];

    /// <summary>Safe to log: the key is never included.</summary>
    public override string ToString() =>
        $"{App}/{Env} release {Release}, endpoint {IngestEndpoint?.ToString() ?? "(none)"}, " +
        $"key {(string.IsNullOrEmpty(IngestKey) ? "not set" : "set")}, sentry {(string.IsNullOrEmpty(SentryDsn) ? "off" : "on")}, " +
        $"sampling {TraceSampleRatio}";
}
