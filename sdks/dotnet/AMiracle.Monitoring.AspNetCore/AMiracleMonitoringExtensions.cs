using System.Reflection;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using OpenTelemetry;
using OpenTelemetry.Logs;

using AMiracle.Monitoring;

// In the hosting namespace on purpose, as ASP.NET Core and Aspire do for host extensions:
// every app already imports it, so adding monitoring really is one line, with no using.
#pragma warning disable IDE0130 // Namespace does not match folder structure
namespace Microsoft.Extensions.Hosting;
#pragma warning restore IDE0130

/// <summary>The one line an app adds: <c>builder.AddAMiracleMonitoring();</c></summary>
public static class AMiracleMonitoringExtensions
{
    /// <summary>
    /// Sends traces, metrics and logs to AMiracle.Monitoring and exceptions to GlitchTip.
    /// With no ingest key and no endpoint it exports nothing and says so in one log line.
    /// Telemetry never throws into the app: exporters run in the background, with bounded
    /// buffers and short timeouts.
    /// </summary>
    public static TBuilder AddAMiracleMonitoring<TBuilder>(this TBuilder builder, Action<AMiracleMonitoringOptions>? configure = null)
        where TBuilder : IHostApplicationBuilder
    {
        ArgumentNullException.ThrowIfNull(builder);
        // Idempotent: a shared "service defaults" helper and the app may both call it. A second
        // registration would add a second exporter per signal and double every byte sent. The
        // marker is private, so an app registering AMiracleMonitoringOptions itself changes nothing.
        if (builder.Services.FirstOrDefault(d => d.ServiceType == typeof(Registered))?.ImplementationInstance is Registered first)
        {
            if (configure is not null)
                first.Options.Warnings = [.. first.Options.Warnings,
                    "AddAMiracleMonitoring was called more than once; the settings of the later call were ignored. Configure it in one place."];
            return builder;
        }

        var o = OptionsResolver.Resolve(builder.Configuration, builder.Environment.EnvironmentName,
            builder.Environment.ApplicationName, Assembly.GetEntryAssembly(), configure);
        builder.Services.AddSingleton(new Registered(o));
        builder.Services.AddSingleton(o);
        builder.Services.AddHostedService<StartupLine>();

        if (!o.Enabled) return builder;

        // Exceptions: independent of the ingest key (a DSN alone reports exceptions).
        if (!string.IsNullOrEmpty(o.SentryDsn))
        {
            builder.Services.AddSingleton<ILoggerProvider, MaskedBreadcrumbs>();
            if (builder is WebApplicationBuilder web)
                web.WebHost.UseSentry(s =>
                {
                    Errors.Configure(s, o);
                    s.MaxRequestBodySize = Sentry.Extensibility.RequestSize.None;
                });
            else
                builder.Logging.AddSentry(s => Errors.Configure(s, o)); // worker services: same settings
        }

        // Traces, metrics, logs: only with somewhere to send them. The resolver has already
        // removed an endpoint that has no key unless it is loopback (local tools, spec D11).
        if (o.IngestEndpoint is null) return builder;

        var otel = builder.Services.AddOpenTelemetry()
            .ConfigureResource(r => MonitoringResource.Configure(r, o))
            .WithTracing(t => Tracing.Configure(t, o))
            .WithMetrics(m => Metering.Configure(m, o));

        if (o.ExportLogs)
        {
            builder.Logging.AddOpenTelemetry(LogExport.ConfigureOptions);
            otel.WithLogging(l => LogExport.Configure(l, o));
        }
        return builder;
    }

    sealed record Registered(AMiracleMonitoringOptions Options);
}

/// <summary>The single line that says what the package is doing; never the key.</summary>
internal sealed partial class StartupLine(AMiracleMonitoringOptions options, ILoggerFactory loggers) : IHostedService
{
    public Task StartAsync(CancellationToken cancellationToken)
    {
        var log = loggers.CreateLogger("AMiracle.Monitoring");
        foreach (var warning in options.Warnings) LogSettingProblem(log, warning);
        if (!log.IsEnabled(LogLevel.Information)) return Task.CompletedTask;
        var o = options;
        var errors = !o.Enabled || string.IsNullOrEmpty(o.SentryDsn) ? "not reported (no SENTRY_DSN)" : "reported to GlitchTip";
        if (!o.Enabled)
            LogDisabled(log);
        else if (o.IngestEndpoint is null)
            LogInert(log, string.IsNullOrEmpty(o.IngestKey) ? "no AMIRACLE_INGEST_KEY or AMIRACLE_INGEST_ENDPOINT" : "AMIRACLE_INGEST_ENDPOINT is not set", errors);
        else
            LogActive(log, o.App ?? "", o.Env ?? "", o.Release ?? "unknown", o.IngestEndpoint,
                string.IsNullOrEmpty(o.IngestKey) ? "without a key (local endpoint)" : "with its ingest key",
                o.TraceSampleRatio, errors);
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    [LoggerMessage(Level = LogLevel.Warning, Message = "AMiracle.Monitoring: {Problem}")]
    static partial void LogSettingProblem(ILogger logger, string problem);

    [LoggerMessage(Level = LogLevel.Information, Message = "AMiracle.Monitoring is disabled (AMIRACLE_ENABLED=false); telemetry is not exported")]
    static partial void LogDisabled(ILogger logger);

    [LoggerMessage(Level = LogLevel.Information, Message = "AMiracle.Monitoring: telemetry is not exported ({Reason}); exceptions are {Errors}")]
    static partial void LogInert(ILogger logger, string reason, string errors);

    [LoggerMessage(Level = LogLevel.Information, Message = "AMiracle.Monitoring: exporting {App}/{Env} release {Release} to {Endpoint} {Auth}, trace sampling {Ratio}; exceptions are {Errors}")]
    static partial void LogActive(ILogger logger, string app, string env, string release, Uri endpoint, string auth, double ratio, string errors);
}
