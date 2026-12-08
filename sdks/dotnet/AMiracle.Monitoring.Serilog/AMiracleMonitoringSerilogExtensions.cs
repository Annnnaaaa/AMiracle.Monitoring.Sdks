using Microsoft.Extensions.DependencyInjection;
using Serilog;
using Serilog.Configuration;
using Serilog.Sinks.OpenTelemetry;

namespace AMiracle.Monitoring;

/// <summary>Serilog support for apps that log through Serilog rather than <c>ILogger</c> providers.</summary>
public static class AMiracleMonitoringSerilogExtensions
{
    sealed class TimeoutHandler(TimeSpan timeout) : DelegatingHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            cts.CancelAfter(timeout);
            return await base.SendAsync(request, cts.Token).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// Sends Serilog events to AMiracle.Monitoring with the same endpoint, key and identity as
    /// <c>AddAMiracleMonitoring</c> (call that first). Message templates, properties and the
    /// current trace and span IDs are kept. When the package is inert this writes nothing.
    /// </summary>
    /// <example><code>
    /// builder.AddAMiracleMonitoring(o => o.ExportLogs = false);
    /// builder.Services.AddSerilog((services, log) => log.WriteTo.AMiracleMonitoring(services));
    /// </code></example>
    public static LoggerConfiguration AMiracleMonitoring(this LoggerSinkConfiguration writeTo, IServiceProvider services)
    {
        ArgumentNullException.ThrowIfNull(writeTo);
        ArgumentNullException.ThrowIfNull(services);
        var options = services.GetService<AMiracleMonitoringOptions>()
            ?? throw new InvalidOperationException("Call builder.AddAMiracleMonitoring() before WriteTo.AMiracleMonitoring(services).");
        return writeTo.AMiracleMonitoring(options);
    }

    /// <summary>The same, with options supplied directly (no dependency injection).</summary>
    public static LoggerConfiguration AMiracleMonitoring(this LoggerSinkConfiguration writeTo, AMiracleMonitoringOptions options)
    {
        ArgumentNullException.ThrowIfNull(writeTo);
        ArgumentNullException.ThrowIfNull(options);
        if (!options.Enabled || options.IngestEndpoint is null)
            return writeTo.Logger(_ => { }); // inert, like the main package

        // A sub-logger gets its own copy of each event, so masking here leaves the app's other sinks alone.
        return writeTo.Logger(sub => sub.Enrich.With(new CredentialMaskingEnricher()).WriteTo.OpenTelemetry(o =>
        {
            // OTLP over HTTP/protobuf: the only protocol the ingest gate speaks.
            o.Protocol = OtlpProtocol.HttpProtobuf;
            o.Endpoint = options.IngestEndpoint.ToString().TrimEnd('/') + "/v1/logs";
            if (!string.IsNullOrEmpty(options.IngestKey))
                o.Headers = new Dictionary<string, string> { ["Authorization"] = "Bearer " + options.IngestKey };
            o.ResourceAttributes = new Dictionary<string, object>
            {
                ["service.name"] = options.App ?? "unknown",
                ["service.version"] = options.Release ?? "unknown",
                ["app"] = options.App ?? "unknown",
                ["env"] = options.Env ?? "unknown",
                ["release"] = options.Release ?? "unknown",
                ["deployment.environment.name"] = options.Env ?? "unknown",
            };
            o.IncludedData = IncludedData.MessageTemplateTextAttribute | IncludedData.TraceIdField | IncludedData.SpanIdField
                | IncludedData.SpecRequiredResourceAttributes;
            // Bounded and quick to give up, so a dead endpoint never holds the app or its shutdown:
            // each upload is cut off after ExportTimeout, and a batch is abandoned after a minute.
            o.HttpMessageHandler = new TimeoutHandler(options.ExportTimeout) { InnerHandler = new SocketsHttpHandler() };
            o.BatchingOptions.QueueLimit = 2048;
            o.BatchingOptions.BufferingTimeLimit = TimeSpan.FromSeconds(2);
            o.BatchingOptions.RetryTimeLimit = TimeSpan.FromMinutes(1);
        },
        // OTEL_EXPORTER_OTLP_* (left over from another backend, or injected by an Aspire
        // AppHost) would otherwise override the endpoint and protocol, and could carry our key
        // to a foreign endpoint. This sink sends only where AMiracle.Monitoring says.
        ignoreEnvironment: true));
    }

    /// <summary>
    /// Masks credential-named properties before the sink renders the message from its template,
    /// so the value appears neither as an attribute nor inside the message text.
    /// </summary>
    sealed class CredentialMaskingEnricher : Serilog.Core.ILogEventEnricher
    {
        static readonly System.Text.RegularExpressions.Regex SensitiveName = new(
            @"(?i)(password|passwd|passphrase|secret|api[._-]?key|private[._-]?key|credential|connection[._-]?string|authorization|cookie)|(^|[._-])(pwd|pass|token)$|[a-z0-9]Token$",
            System.Text.RegularExpressions.RegexOptions.Compiled);

        public void Enrich(Serilog.Events.LogEvent logEvent, Serilog.Core.ILogEventPropertyFactory propertyFactory)
        {
            foreach (var name in logEvent.Properties.Keys.Where(k => SensitiveName.IsMatch(k)).ToList())
                logEvent.AddOrUpdateProperty(new Serilog.Events.LogEventProperty(name, new Serilog.Events.ScalarValue("****")));
        }
    }
}
