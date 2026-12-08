using System.Globalization;
using System.Net;
using System.Reflection;
using System.Text;
using Microsoft.Extensions.Configuration;

namespace AMiracle.Monitoring;

/// <summary>
/// Builds the effective options: environment variables, then the config section, then code.
/// Never throws: telemetry must not stop an app from starting (spec, Invariants). A bad value
/// turns that part off, or falls back to its default, and is reported as a warning at startup.
/// </summary>
internal static class OptionsResolver
{
    internal const string Section = "AMiracleMonitoring";

    internal static AMiracleMonitoringOptions Resolve(
        IConfiguration configuration, string environmentName, string applicationName,
        Assembly? entryAssembly, Action<AMiracleMonitoringOptions>? configure)
    {
        var section = configuration.GetSection(Section);
        string? Get(string sectionKey, string envVar) =>
            NonEmpty(section[sectionKey]) ?? NonEmpty(configuration[envVar]);
        var warnings = new List<string>();

        var o = new AMiracleMonitoringOptions
        {
            App = Get("App", "AMIRACLE_APP") ?? Kebab(applicationName),
            Env = Get("Env", "AMIRACLE_ENV") ?? environmentName.ToLowerInvariant(),
            Release = Get("Release", "AMIRACLE_RELEASE") ?? InformationalVersion(entryAssembly),
            IngestKey = Get("IngestKey", "AMIRACLE_INGEST_KEY"),
            SentryDsn = Get("SentryDsn", "SENTRY_DSN"),
        };

        if (Get("IngestEndpoint", "AMIRACLE_INGEST_ENDPOINT") is { } endpoint)
        {
            if (Uri.TryCreate(endpoint, UriKind.Absolute, out var uri)) o.IngestEndpoint = uri;
            else warnings.Add($"AMIRACLE_INGEST_ENDPOINT '{Redact(endpoint)}' is not an absolute URL; telemetry is not exported");
        }
        if (Get("TraceSampleRatio", "AMIRACLE_TRACE_SAMPLE_RATIO") is { } ratio)
        {
            if (double.TryParse(ratio, NumberStyles.Float, CultureInfo.InvariantCulture, out var r)) o.TraceSampleRatio = r;
            else warnings.Add($"AMIRACLE_TRACE_SAMPLE_RATIO '{ratio}' is not a number (use a dot, e.g. 0.5); sampling every trace");
        }
        if (Get("Enabled", "AMIRACLE_ENABLED") is { } enabled)
        {
            if (ParseBool(enabled) is { } e) o.Enabled = e;
            else warnings.Add($"AMIRACLE_ENABLED '{enabled}' is not true/false/1/0/yes/no; leaving monitoring on");
        }

        configure?.Invoke(o);
        Validate(o, warnings);
        o.Warnings = warnings;
        return o;
    }

    /// <summary>Checks the final values, including those set in code, and repairs or switches off what is wrong.</summary>
    static void Validate(AMiracleMonitoringOptions o, List<string> warnings)
    {
        if (o.TraceSampleRatio is < 0 or > 1 || double.IsNaN(o.TraceSampleRatio))
        {
            warnings.Add($"TraceSampleRatio {o.TraceSampleRatio.ToString(CultureInfo.InvariantCulture)} is outside 0..1; sampling every trace");
            o.TraceSampleRatio = 1.0;
        }
        if (o.ExportTimeout < TimeSpan.FromMilliseconds(100) || o.ExportTimeout > TimeSpan.FromSeconds(30))
        {
            warnings.Add($"ExportTimeout {o.ExportTimeout} is outside 100 ms..30 s; using 2 s");
            o.ExportTimeout = TimeSpan.FromSeconds(2);
        }
        if (string.IsNullOrWhiteSpace(o.App)) o.App = "unknown-app";
        if (string.IsNullOrWhiteSpace(o.Env)) o.Env = "unknown";

        if (o.IngestEndpoint is { } uri)
        {
            if (!uri.IsAbsoluteUri || uri.Scheme is not ("http" or "https") || !string.IsNullOrEmpty(uri.Query)
                || !string.IsNullOrEmpty(uri.Fragment) || !string.IsNullOrEmpty(uri.UserInfo))
            {
                warnings.Add($"IngestEndpoint '{Redact(uri.OriginalString)}' must be an absolute http(s) URL with no user name, password or query; telemetry is not exported");
                o.IngestEndpoint = null;
            }
            else if (string.IsNullOrEmpty(o.IngestKey) && !IsLoopback(uri))
            {
                // No key means inert (spec): a key that failed to mount must not turn into
                // anonymous traffic the gate refuses. Keyless export is for local tools only.
                warnings.Add($"AMIRACLE_INGEST_ENDPOINT is set to a non-local address but AMIRACLE_INGEST_KEY is not; telemetry is not exported");
                o.IngestEndpoint = null;
            }
        }

        if (!string.IsNullOrEmpty(o.SentryDsn))
        {
            o.SentryDsn = NormalizeDsn(o.SentryDsn);
            if (o.SentryDsn is null)
                warnings.Add("SENTRY_DSN is not a valid DSN (https://<key>@<host>/<project>); exceptions are not reported");
        }
    }

    /// <summary>Text for a log line: a URL's user name and password replaced.</summary>
    internal static string Redact(string value)
    {
        var at = value.IndexOf('@', StringComparison.Ordinal);
        var scheme = value.IndexOf("://", StringComparison.Ordinal);
        return at > 0 && scheme > 0 && at > scheme ? value[..(scheme + 3)] + "****" + value[at..] : value;
    }

    internal static bool IsLoopback(Uri uri) =>
        uri.IsLoopback || uri.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase)
        || (IPAddress.TryParse(uri.Host.Trim('[', ']'), out var ip) && IPAddress.IsLoopback(ip));

    /// <summary>
    /// The DSN in the shape the Sentry SDK accepts, or null. Anything else would throw inside
    /// Sentry at startup. A trailing slash (a common paste error) is removed; the public key
    /// (before any ':') and the project id (the last path segment) must be present.
    /// </summary>
    internal static string? NormalizeDsn(string dsn)
    {
        var trimmed = dsn.Trim().TrimEnd('/');
        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var u) || u.Scheme is not ("http" or "https")) return null;
        var publicKey = u.UserInfo.Split(':')[0];
        var path = u.AbsolutePath.Trim('/');
        var project = path[(path.LastIndexOf('/') + 1)..];
        if (publicKey.Length == 0 || project.Length == 0 || !string.IsNullOrEmpty(u.Query) || !string.IsNullOrEmpty(u.Fragment)) return null;
        return trimmed;
    }

    static bool? ParseBool(string value) => value.Trim().ToLowerInvariant() switch
    {
        "true" or "1" or "yes" or "on" => true,
        "false" or "0" or "no" or "off" => false,
        _ => null,
    };

    static string? NonEmpty(string? value) => string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    static string? InformationalVersion(Assembly? assembly) =>
        assembly?.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
        ?? assembly?.GetName().Version?.ToString();

    /// <summary>"Contoso.Orders.Api" becomes "contoso-orders-api", the registry's slug form.</summary>
    internal static string Kebab(string name)
    {
        var sb = new StringBuilder(name.Length);
        foreach (var c in name)
        {
            if (char.IsAsciiLetterOrDigit(c)) sb.Append(char.ToLowerInvariant(c));
            else if (sb.Length > 0 && sb[^1] != '-') sb.Append('-');
        }
        return sb.ToString().Trim('-');
    }
}
