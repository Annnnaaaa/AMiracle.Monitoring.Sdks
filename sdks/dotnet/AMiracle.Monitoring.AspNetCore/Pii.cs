using System.Collections;
using System.Collections.Concurrent;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using OpenTelemetry;
using OpenTelemetry.Logs;

namespace AMiracle.Monitoring;

/// <summary>Rules shared by the log processor, the Serilog enricher and the Sentry scrubbing.</summary>
internal static partial class Pii
{
    public const string Mask = "****";
    public const string OriginalFormat = "{OriginalFormat}";

    /// <summary>Text longer than this is cut before scrubbing: Sentry keeps ~8 KB of a message anyway.</summary>
    public const int MaxScrubLength = 16 * 1024;

    /// <summary>Names that are credentials whatever their value (the Collector's key rule).</summary>
    [GeneratedRegex(@"(?i)(password|passwd|passphrase|secret|api[._-]?key|private[._-]?key|credential|connection[._-]?string|authorization|cookie)|(^|[._-])(pwd|pass|token)$|[a-z0-9]Token$")]
    public static partial Regex SensitiveName();

    public static bool IsSensitive(string name) => name != OriginalFormat && SensitiveName().IsMatch(name);

    /// <summary>Replaces every occurrence of each secret value (3+ characters, so "1" or "a" never match) in the text.</summary>
    public static string? MaskValues(string? text, IEnumerable<string?> secrets)
    {
        if (string.IsNullOrEmpty(text)) return text;
        foreach (var s in secrets.Where(s => s is { Length: >= 3 }).Distinct().OrderByDescending(s => s!.Length))
            text = text.Replace(s!, Mask, StringComparison.Ordinal);
        return text;
    }

    // ---- message templates ---------------------------------------------------------------

    /// <summary>A parsed template: literal text and placeholders, in order.</summary>
    internal sealed record Template(IReadOnlyList<string> Literals, IReadOnlyList<Hole> Holes)
    {
        /// <summary>Anchored regex with one capture per placeholder, to find the values inside rendered text.</summary>
        public Regex Matcher { get; } = BuildMatcher(Literals);
    }

    /// <param name="Name">The placeholder name without "@" or "$".</param>
    /// <param name="Spec">Alignment and format exactly as written after the name, e.g. ",5:F1" or "".</param>
    internal sealed record Hole(string Name, string Spec);

    static readonly ConcurrentDictionary<string, Template> Cache = new(StringComparer.Ordinal);

    /// <summary>
    /// Parses like Microsoft.Extensions.Logging's LogValuesFormatter: "{{" and "}}" are literal
    /// braces, "{Name[,align][:format]}" is a hole, "@" and "$" prefixes are ignored. Literals has
    /// one more entry than Holes.
    /// </summary>
    public static Template Parse(string template)
    {
        if (Cache.TryGetValue(template, out var cached)) return cached;
        var literals = new List<string>();
        var holes = new List<Hole>();
        var text = new StringBuilder();
        for (var i = 0; i < template.Length; i++)
        {
            var c = template[i];
            if (c == '{' && i + 1 < template.Length && template[i + 1] == '{') { text.Append('{'); i++; continue; }
            if (c == '}' && i + 1 < template.Length && template[i + 1] == '}') { text.Append('}'); i++; continue; }
            var close = c == '{' ? template.IndexOf('}', i + 1) : -1;
            if (close < 0) { text.Append(c); continue; }

            var inner = template[(i + 1)..close];
            var cut = inner.IndexOfAny([',', ':']);
            var name = (cut < 0 ? inner : inner[..cut]).TrimStart('@', '$').Trim();
            literals.Add(text.ToString());
            text.Clear();
            holes.Add(new Hole(name, cut < 0 ? "" : inner[cut..]));
            i = close;
        }
        literals.Add(text.ToString());
        var parsed = new Template(literals, holes);
        if (Cache.Count < 512) Cache.TryAdd(template, parsed);
        return parsed;
    }

    static Regex BuildMatcher(IReadOnlyList<string> literals)
    {
        var sb = new StringBuilder("^");
        for (var i = 0; i < literals.Count; i++)
        {
            if (i > 0) sb.Append("(.*?)");
            sb.Append(Regex.Escape(literals[i]));
        }
        sb.Append('$');
        // NonBacktracking: linear in the input, whatever the template looks like.
        return new Regex(sb.ToString(), RegexOptions.Singleline | RegexOptions.NonBacktracking | RegexOptions.CultureInvariant);
    }

    /// <summary>
    /// Renders a template with credential-named values masked, the way MEL renders it (invariant
    /// culture, format and alignment honoured, "(null)", sequences joined with ", "). Values are
    /// taken by position when the names line up (repeated names included), else by name.
    /// Returns null when the values do not fit the template.
    /// </summary>
    public static string? RenderMasked(string template, IReadOnlyList<KeyValuePair<string, object?>> values)
    {
        var t = Parse(template);
        var args = values.Where(v => v.Key != OriginalFormat).ToList();
        var positional = args.Count == t.Holes.Count && args.Select(a => a.Key).SequenceEqual(t.Holes.Select(h => h.Name), StringComparer.Ordinal);
        Dictionary<string, object?>? byName = null;
        if (!positional)
        {
            byName = new Dictionary<string, object?>(StringComparer.Ordinal);
            foreach (var a in args) byName[a.Key] = a.Value; // last wins: repeated names are fine
        }

        var sb = new StringBuilder(t.Literals[0]);
        for (var i = 0; i < t.Holes.Count; i++)
        {
            var hole = t.Holes[i];
            object? value;
            if (positional) value = args[i].Value;
            else if (!byName!.TryGetValue(hole.Name, out value)) return null;
            sb.Append(IsSensitive(hole.Name) ? Mask : Format(value, hole.Spec));
            sb.Append(t.Literals[i + 1]);
        }
        return sb.ToString();
    }

    static string Format(object? value, string spec)
    {
        if (value is null) return "(null)";
        if (value is IEnumerable seq and not string)
            value = string.Join(", ", seq.Cast<object?>().Select(v => v ?? "(null)"));
        try
        {
            return string.Format(CultureInfo.InvariantCulture, "{0" + spec + "}", value);
        }
        catch (FormatException)
        {
            return Convert.ToString(value, CultureInfo.InvariantCulture) ?? "";
        }
    }

    /// <summary>
    /// Finds the values of credential-named placeholders inside text rendered from the template
    /// (all that is left of a non-string value once Sentry has the event) and masks them.
    /// Returns the masked text and the values found, so they can be masked elsewhere too.
    /// </summary>
    public static (string Text, IReadOnlyList<string> Secrets) MaskRendered(string template, string rendered)
    {
        var t = Parse(template);
        if (!t.Holes.Any(h => IsSensitive(h.Name)) || rendered.Length > MaxScrubLength) return (rendered, []);
        var m = t.Matcher.Match(rendered);
        if (!m.Success) return (rendered, []);

        var secrets = new List<string>();
        var sb = new StringBuilder(rendered.Length);
        var at = 0;
        for (var i = 0; i < t.Holes.Count; i++)
        {
            var g = m.Groups[i + 1];
            if (!IsSensitive(t.Holes[i].Name)) continue;
            sb.Append(rendered, at, g.Index - at).Append(Mask);
            if (g.Length > 0) secrets.Add(g.Value);
            at = g.Index + g.Length;
        }
        sb.Append(rendered, at, rendered.Length - at);
        return (sb.ToString(), secrets);
    }
}

/// <summary>
/// Masks credential-named properties of a log record, in its attributes AND in its formatted
/// message. The Collector can mask the attribute by name, but by then the message already
/// contains the value, and only the SDK knows which part of it came from which placeholder
/// (found by the conformance suite). Never throws: a processor runs inside ILogger.Log.
/// </summary>
internal sealed class CredentialMaskingProcessor : BaseProcessor<LogRecord>
{
    public override void OnEnd(LogRecord data)
    {
        try
        {
            if (data.Attributes is not { Count: > 0 } attributes || !attributes.Any(a => Pii.IsSensitive(a.Key))) return;

            var secrets = attributes.Where(a => Pii.IsSensitive(a.Key)).Select(a => Convert.ToString(a.Value, CultureInfo.InvariantCulture)).ToList();
            data.Attributes = [.. attributes.Select(a => Pii.IsSensitive(a.Key) ? new KeyValuePair<string, object?>(a.Key, Pii.Mask) : a)];

            if (data.FormattedMessage is null) return;
            var template = attributes.FirstOrDefault(a => a.Key == Pii.OriginalFormat).Value as string;
            var rendered = template is null ? null : Pii.RenderMasked(template, attributes);
            // Rendering masks by position; MaskValues also catches the same secret logged under another name.
            data.FormattedMessage = Pii.MaskValues(rendered ?? data.FormattedMessage, secrets);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            data.FormattedMessage = Pii.Mask; // unreadable beats leaked
        }
    }
}
