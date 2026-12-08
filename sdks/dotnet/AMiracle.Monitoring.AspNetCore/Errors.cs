using System.Diagnostics;
using System.Globalization;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using Sentry;
using Sentry.Extensions.Logging;

namespace AMiracle.Monitoring;

/// <summary>
/// Exceptions go to GlitchTip through the official Sentry SDK (spec, component 3). They go
/// there DIRECTLY, never through the Collector and its PII rules, so everything that could
/// carry personal data or secrets is scrubbed here, before it leaves the process.
/// </summary>
internal static partial class Errors
{
    public const string TraceIdTag = "otel.trace_id";
    public const string SpanIdTag = "otel.span_id";

    /// <summary>How long shutdown waits for queued events. With the 3 OTel exporters at ExportTimeout each, this keeps a dead backend inside Docker's 10 s grace period.</summary>
    public static readonly TimeSpan ShutdownTimeout = TimeSpan.FromSeconds(1);

    /// <summary>The settings shared by web apps and worker services.</summary>
    public static void Configure(SentryOptions s, AMiracleMonitoringOptions o)
    {
        s.Dsn = o.SentryDsn;
        s.Release = o.Release;
        s.Environment = o.Env;
        s.SendDefaultPii = false;  // no user, IP, cookies or bodies
        s.ServerName = o.App;      // not the host name
        s.AttachStacktrace = true;
        s.ShutdownTimeout = ShutdownTimeout;
        // Tracing is OpenTelemetry's job. Sentry neither samples spans nor adds its own
        // sentry-trace/baggage headers to outgoing calls (they would leak release, environment
        // and route names to third parties, and start a second, unrelated trace).
        s.TracesSampleRate = 0;
        s.TracePropagationTargets = [];
        // Sentry's own log breadcrumbs carry only the rendered text, so a credential-named value
        // cannot be found in them. MaskedBreadcrumbs adds them instead, from the template and values.
        if (s is SentryLoggingOptions logging) logging.MinimumBreadcrumbLevel = LogLevel.None;

        s.SetBeforeSend((ev, _) =>
        {
            if (Activity.Current is { } activity)
            {
                // One trace ID everywhere: GlitchTip's trace context matches OpenObserve,
                // and the tag makes it searchable in GlitchTip.
                ev.Contexts.Trace.TraceId = SentryId.Parse(activity.TraceId.ToHexString());
                ev.Contexts.Trace.SpanId = SpanId.Parse(activity.SpanId.ToHexString());
                ev.SetTag(TraceIdTag, activity.TraceId.ToHexString());
                ev.SetTag(SpanIdTag, activity.SpanId.ToHexString());
            }
            ScrubEvent(ev);
            ev.SetTag("app", o.App ?? "");
            return ev;
        });
        s.SetBeforeBreadcrumb((b, _) => ScrubBreadcrumb(b));

        o.ConfigureSentry?.Invoke(s);
    }

    /// <summary>Everything that can carry personal data or secrets, in one place.</summary>
    internal static void ScrubEvent(SentryEvent ev)
    {
        var secrets = MaskTemplateValues(ev);
        ScrubRequest(ev);
        ScrubText(ev, secrets);
        ScrubTags(ev, secrets);
        ScrubExceptionData(ev);
        ShortenPaths(ev);
    }

    // --- request -------------------------------------------------------------------------

    /// <summary>Headers worth keeping for debugging that do not identify the user by themselves.</summary>
    static readonly HashSet<string> SafeHeaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "Host", "User-Agent", "Accept", "Accept-Encoding", "Accept-Language", "Content-Type", "Content-Length",
    };

    /// <summary>
    /// SendDefaultPii=false still sends the query string and headers such as X-Forwarded-For
    /// (the end user's IP behind Caddy). Keep only safe headers, and scrub even those (a
    /// User-Agent is client-controlled text); scrub the URL, decoded, and the query.
    /// </summary>
    internal static void ScrubRequest(SentryEvent ev)
    {
        var request = ev.Request;
        if (request is null) return;
        request.QueryString = Scrub(Decode(request.QueryString));
        request.Url = Scrub(Decode(request.Url));
        request.Cookies = null;
        foreach (var name in request.Headers.Keys.ToList())
        {
            if (!SafeHeaders.Contains(name)) request.Headers.Remove(name);
            else request.Headers[name] = Scrub(request.Headers[name]) ?? "";
        }
        foreach (var name in request.Env.Keys.ToList())
            request.Env.Remove(name); // REMOTE_ADDR and friends
    }

    /// <summary>"Bearer%20abc" in a path would slip past the patterns while encoded.</summary>
    static string? Decode(string? value)
    {
        if (string.IsNullOrEmpty(value)) return value;
        try { return Uri.UnescapeDataString(value); }
        catch (UriFormatException) { return value; }
    }

    // --- text, tags, breadcrumbs --------------------------------------------------------------

    // All scrubbing patterns run with NonBacktracking: linear in the input, so a logged
    // megabyte cannot pin the request thread (they run inside ILogger.Log and on capture).
    const RegexOptions Linear = RegexOptions.NonBacktracking | RegexOptions.CultureInvariant;

    /// <summary>name=value where the name looks like a credential: query strings, "Password = x" in a rendered object.</summary>
    [GeneratedRegex(@"(?i)([A-Za-z0-9_.\[\]-]*(password|passwd|pwd|secret|token|api[_-]?key|apikey|auth|signature|sig)[A-Za-z0-9_.\[\]-]*)(\s*=\s*)([^\s&#,;}]*)", Linear)]
    private static partial Regex SensitiveAssignment();

    /// <summary>The same inside JSON: "accessToken":"value".</summary>
    [GeneratedRegex(@"(?i)(""[^""]*(password|passwd|pwd|secret|token|api[_-]?key|apikey|auth)[^""]*""\s*:\s*"")([^""]*)("")", Linear)]
    private static partial Regex SensitiveJson();

    // The server-side Collector's value rules, for the path that bypasses it.
    [GeneratedRegex(@"(?i)bearer\s+[a-z0-9._~+/=-]+", Linear)] private static partial Regex BearerToken();
    [GeneratedRegex(@"eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*", Linear)] private static partial Regex Jwt();
    [GeneratedRegex(@"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", Linear)] private static partial Regex Email();
    [GeneratedRegex(@"\b(?:4\d{3}|5[1-5]\d{2}|2[2-7]\d{2}|6011|65\d{2})(?:[ -]?\d{4}){3}\b", Linear)] private static partial Regex Card();
    [GeneratedRegex(@"\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b", Linear)] private static partial Regex Amex();
    [GeneratedRegex(@"amk_(srv|pub)_[A-Za-z0-9]{20,}", Linear)] private static partial Regex IngestKey();

    internal static string MaskQuery(string value) =>
        SensitiveJson().Replace(SensitiveAssignment().Replace(value, "$1$3****"), "$1****$4");

    /// <summary>Masks credentials and personal data in free text: assignments, tokens, emails, cards.</summary>
    internal static string? Scrub(string? text)
    {
        if (string.IsNullOrEmpty(text)) return text;
        if (text.Length > Pii.MaxScrubLength) text = text[..Pii.MaxScrubLength] + "â€¦[truncated]";
        var result = MaskQuery(text);
        foreach (var rx in new[] { BearerToken(), Jwt(), Email(), Card(), Amex(), IngestKey() })
            result = rx.Replace(result, Pii.Mask);
        return result;
    }

    /// <summary>
    /// An event from ILogger has the template in Message.Message and the rendered text in
    /// Formatted. Values of credential-named placeholders are masked by position, whatever
    /// their type (Sentry turns only string values into tags, so a Guid or an object would
    /// otherwise stay in the text). Returns the values found, to mask elsewhere in the event.
    /// </summary>
    static List<string> MaskTemplateValues(SentryEvent ev)
    {
        var secrets = new List<string>();
        if (ev.Message is { Message: { } template, Formatted: { } formatted } m && template != formatted)
        {
            var (text, found) = Pii.MaskRendered(template, formatted);
            m.Formatted = text;
            secrets.AddRange(found);
        }
        // A logged credential-named string property is also a tag.
        secrets.AddRange(ev.Tags.Where(t => Pii.IsSensitive(t.Key)).Select(t => t.Value));
        return secrets;
    }

    /// <summary>The event's own text: message and exception messages.</summary>
    internal static void ScrubText(SentryEvent ev, IReadOnlyList<string> secrets)
    {
        if (ev.Message is { } m)
        {
            m.Formatted = Scrub(Pii.MaskValues(m.Formatted, secrets));
            m.Message = Scrub(m.Message);
        }
        foreach (var ex in ev.SentryExceptions ?? []) ex.Value = Scrub(Pii.MaskValues(ex.Value, secrets));
    }

    /// <summary>
    /// Structured log properties become searchable tags (e.g. a logged {Email}). Credential-named
    /// tags are removed; every other value gets the text rules.
    /// </summary>
    internal static void ScrubTags(SentryEvent ev, IReadOnlyList<string> secrets)
    {
        foreach (var (key, value) in ev.Tags.ToList())
        {
            if (key.StartsWith("otel.", StringComparison.Ordinal)) continue;
            if (Pii.IsSensitive(key)) ev.UnsetTag(key);
            else if (Scrub(Pii.MaskValues(value, secrets)) is { } scrubbed && scrubbed != value) ev.SetTag(key, scrubbed);
        }
    }

    /// <summary>Exception.Data travels as mechanism.data; apps and libraries put context there.</summary>
    static void ScrubExceptionData(SentryEvent ev)
    {
        foreach (var ex in ev.SentryExceptions ?? [])
        {
            if (ex.Mechanism?.Data is not { Count: > 0 } data) continue;
            foreach (var key in data.Keys.ToList())
            {
                if (Pii.IsSensitive(key)) data.Remove(key);
                else if (data[key] is { } v && !(v is int or long or bool))
                    data[key] = Scrub(Convert.ToString(v, CultureInfo.InvariantCulture)) ?? "";
            }
        }
    }

    /// <summary>"C:\Users\jane\src\app\X.cs" names the developer; "~\src\app\X.cs" does not.</summary>
    [GeneratedRegex(@"^(?:[A-Za-z]:)?[\\/](?:Users|home)[\\/][^\\/]+", Linear)] private static partial Regex HomeDir();

    static void ShortenPaths(SentryEvent ev)
    {
        foreach (var ex in ev.SentryExceptions ?? [])
            foreach (var frame in ex.Stacktrace?.Frames ?? [])
                if (frame.AbsolutePath is { } p) frame.AbsolutePath = HomeDir().Replace(p, "~");
    }

    /// <summary>
    /// Breadcrumbs reach GlitchTip without passing the Collector, so they get the same rules.
    /// Log breadcrumbs come from MaskedBreadcrumbs already masked by name; this covers the rest
    /// (HTTP client breadcrumbs, anything an app adds itself).
    /// </summary>
    internal static Breadcrumb ScrubBreadcrumb(Breadcrumb b) => new(
        Scrub(Pii.MaskValues(b.Message, b.Data?.Where(kv => Pii.IsSensitive(kv.Key)).Select(kv => kv.Value) ?? [])) ?? "",
        b.Type ?? "default",
        b.Data?.Where(kv => !Pii.IsSensitive(kv.Key)).ToDictionary(kv => kv.Key, kv => Scrub(kv.Value) ?? ""),
        b.Category,
        b.Level);
}

/// <summary>
/// Adds a breadcrumb per log line (Information and above, as Sentry would), rendered from the
/// template with credential-named values masked. Replaces Sentry's own log breadcrumbs, which
/// only see the rendered text.
/// </summary>
internal sealed class MaskedBreadcrumbs : ILoggerProvider
{
    public ILogger CreateLogger(string categoryName) => new Logger(categoryName);

    public void Dispose() { }

    sealed class Logger(string category) : ILogger
    {
        // Sentry's own diagnostics would feed back into it.
        readonly bool _ignored = category.StartsWith("Sentry", StringComparison.Ordinal);

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => !_ignored && logLevel >= LogLevel.Information && logLevel != LogLevel.None;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            if (!IsEnabled(logLevel)) return;
            try
            {
                string? message = null;
                if (state is IReadOnlyList<KeyValuePair<string, object?>> values
                    && values.FirstOrDefault(v => v.Key == Pii.OriginalFormat).Value is string template)
                {
                    var secrets = values.Where(v => Pii.IsSensitive(v.Key)).Select(v => Convert.ToString(v.Value, CultureInfo.InvariantCulture));
                    message = Pii.MaskValues(Pii.RenderMasked(template, values), secrets);
                    // A template whose values do not fit is shown as the template: no values, no leak.
                    message ??= template;
                }
                message ??= formatter(state, exception);
                SentrySdk.AddBreadcrumb(message, category, "default", null, logLevel switch
                {
                    LogLevel.Critical => BreadcrumbLevel.Fatal,
                    LogLevel.Error => BreadcrumbLevel.Error,
                    LogLevel.Warning => BreadcrumbLevel.Warning,
                    _ => BreadcrumbLevel.Info,
                });
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                // Telemetry never throws into the app.
            }
        }
    }
}
