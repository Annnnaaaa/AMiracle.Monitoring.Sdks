using OpenTelemetry;
using OpenTelemetry.Exporter;
using OpenTelemetry.Logs;
using OpenTelemetry.Metrics;
using OpenTelemetry.Resources;
using OpenTelemetry.Trace;

namespace AMiracle.Monitoring;

/// <summary>Names of the package's OTLP exporters (named options, one per signal).</summary>
internal static class Signals
{
    public const string Traces = "amiracle-traces";
    public const string Metrics = "amiracle-metrics";
    public const string Logs = "amiracle-logs";
}

/// <summary>Identity on every span, metric and log record.</summary>
internal static class MonitoringResource
{
    public static void Configure(ResourceBuilder resource, AMiracleMonitoringOptions o) => resource
        // service.name is client-owned and NOT identity: one app may run several services.
        // It defaults to the app; an app can rename it with OTEL_SERVICE_NAME.
        .AddService(serviceName: o.App!, serviceVersion: o.Release)
        .AddAttributes(new KeyValuePair<string, object>[]
        {
            // Advisory: the gate overwrites app and env from the key (ADR 0001). Kept so that
            // local development (no gate) and the Sentry event agree with what lands in OpenObserve.
            new("app", o.App!),
            new("env", o.Env!),
            new("release", o.Release ?? "unknown"),
            new("deployment.environment.name", o.Env!),
        });
}

internal static class Exporters
{
    /// <summary>
    /// OTLP over HTTP with protobuf, set explicitly: the .NET exporter defaults to gRPC, which
    /// the ingest gate does not speak. The key goes in the Authorization header only.
    /// </summary>
    public static Action<OtlpExporterOptions> For(AMiracleMonitoringOptions o, string path) => e =>
    {
        e.Protocol = OtlpExportProtocol.HttpProtobuf;
        e.Endpoint = new Uri(o.IngestEndpoint!.ToString().TrimEnd('/') + path);
        e.Headers = string.IsNullOrEmpty(o.IngestKey) ? null : "Authorization=Bearer " + o.IngestKey;
        e.TimeoutMilliseconds = (int)o.ExportTimeout.TotalMilliseconds;
        // Bounded: when the queue is full, NEW data is dropped (OpenTelemetry's batch processor);
        // the app's memory never grows with an outage. These options apply to traces; logs use
        // the same batch processor defaults (queue 2048), and metrics are a periodic reader that
        // holds only the current aggregates, so neither grows with an outage either.
        e.ExportProcessorType = ExportProcessorType.Batch;
        e.BatchExportProcessorOptions = new() { MaxQueueSize = 2048, MaxExportBatchSize = 512 };
    };
}

internal static partial class Tracing
{
    public static void Configure(TracerProviderBuilder t, AMiracleMonitoringOptions o) => t
        // Sampling lives in the SDK: the Collector does none (ADR 0001, A1).
        .SetSampler(new ParentBasedSampler(new TraceIdRatioBasedSampler(o.TraceSampleRatio)))
        .AddAspNetCoreInstrumentation()
        // Not Sentry's own uploads to GlitchTip: they are the SDK's traffic, not the app's.
        .AddHttpClientInstrumentation(h => h.FilterHttpRequestMessage = req => !IsSentryUpload(req.RequestUri, o))
        // Npgsql emits a span per database call itself (EF Core over PostgreSQL included), so this
        // costs nothing in an app without it. EF Core's own query-level spans need
        // OpenTelemetry.Instrumentation.EntityFrameworkCore, still prerelease upstream; a stable
        // package must not depend on it (NU5104). Add it when it ships stable.
        .AddSource("Npgsql")
        .AddOtlpExporter(Signals.Traces, Exporters.For(o, "/v1/traces"));
}

internal static partial class Tracing
{
    static bool IsSentryUpload(Uri? request, AMiracleMonitoringOptions o) =>
        request is not null && o.SentryDsn is { } dsn && Uri.TryCreate(dsn, UriKind.Absolute, out var d)
        && request.Host.Equals(d.Host, StringComparison.OrdinalIgnoreCase) && request.Port == d.Port
        && request.AbsolutePath.Contains("/envelope", StringComparison.Ordinal);
}

internal static class Metering
{
    public static void Configure(MeterProviderBuilder m, AMiracleMonitoringOptions o) => m
        .AddAspNetCoreInstrumentation()
        .AddHttpClientInstrumentation()
        .AddRuntimeInstrumentation()
        .AddMeter("Npgsql")
        .AddOtlpExporter(Signals.Metrics, Exporters.For(o, "/v1/metrics"));
}

internal static class LogExport
{
    /// <summary>Message templates and their properties survive as attributes; each record carries its trace ID.</summary>
    public static void ConfigureOptions(OpenTelemetryLoggerOptions l)
    {
        l.IncludeFormattedMessage = true;
        // Scope values are not masked here (the processor sees only the record's own attributes).
        // On the keyed path the Collector's name rules mask them; keyless export goes only to a
        // local tool on this machine, which is acceptable.
        l.IncludeScopes = true;
        l.ParseStateValues = true;
    }

    public static void Configure(LoggerProviderBuilder l, AMiracleMonitoringOptions o) => l
        .AddProcessor(new CredentialMaskingProcessor()) // before the exporter: it sees masked records
        .AddOtlpExporter(Signals.Logs, Exporters.For(o, "/v1/logs"));
}
