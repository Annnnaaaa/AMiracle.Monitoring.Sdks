// Settings for the Flutter SDK. Same names and rules as every other AMiracle SDK
// (sdks/dotnet/.../OptionsResolver.cs, sdks/js/src/core/settings.ts): code options win over
// --dart-define values, and a bad value is a warning plus a safe default, never a crash.
import 'anonymize.dart' show uuidPattern;

/// Settings given in code. Every field is optional; an unset one falls back to its
/// `--dart-define` value.
class AMiracleMonitoringOptions {
  const AMiracleMonitoringOptions({
    this.app,
    this.env,
    this.release,
    this.publicIngestKey,
    this.ingestEndpoint,
    this.sentryDsn,
    this.enabled,
    this.traces,
    this.traceSampleRatio,
    this.tracePropagation,
    this.analytics,
    this.umamiUrl,
    this.umamiWebsiteId,
    this.events,
  });

  final String? app;
  final String? env;
  final String? release;
  final String? publicIngestKey;
  final String? ingestEndpoint;
  final String? sentryDsn;
  final bool? enabled;

  /// Spans to the ingest gate (default on wherever logs are exported).
  final bool? traces;

  /// Probability that a trace is recorded, 0..1 (`AMIRACLE_TRACE_SAMPLE_RATIO`, default 1).
  final double? traceSampleRatio;

  /// Hosts that receive `traceparent`: exact host, any port (`AMIRACLE_TRACE_PROPAGATION`).
  final List<String>? tracePropagation;

  /// Usage analytics to Umami (default on when both Umami settings are present).
  final bool? analytics;
  final String? umamiUrl;
  final String? umamiWebsiteId;

  /// When given, `track()` sends only these event names.
  final List<String>? events;
}

/// What the SDK will actually do, after defaults and validation.
class ResolvedSettings {
  ResolvedSettings._({
    required this.app,
    required this.env,
    required this.release,
    required this.ingestEndpoint,
    required this.publicIngestKey,
    required this.sentryDsn,
    required this.warnings,
    this.exportTraces = false,
    this.traceSampleRatio = 1.0,
    this.tracePropagation = const [],
    this.umamiUrl,
    this.umamiWebsiteId,
    this.events,
  });

  final String app;
  final String env;
  final String? release;

  /// Null when logs are not exported.
  final Uri? ingestEndpoint;
  final String? publicIngestKey;

  /// Null when errors are not reported.
  final String? sentryDsn;
  final List<String> warnings;

  /// Spans go to the same endpoint, with the same key, as logs.
  final bool exportTraces;
  final double traceSampleRatio;
  final List<String> tracePropagation;

  /// Both null when analytics is off.
  final Uri? umamiUrl;
  final String? umamiWebsiteId;
  final List<String>? events;

  bool get exportLogs => ingestEndpoint != null && publicIngestKey != null;
  bool get reportErrors => sentryDsn != null;
  bool get sendAnalytics => umamiUrl != null && umamiWebsiteId != null;
}

/// The `--dart-define` values. `String.fromEnvironment` only works with a constant name,
/// so each one is read here explicitly.
Map<String, String> compileTimeDefines() => const {
      'AMIRACLE_APP': String.fromEnvironment('AMIRACLE_APP'),
      'AMIRACLE_ENV': String.fromEnvironment('AMIRACLE_ENV'),
      'AMIRACLE_RELEASE': String.fromEnvironment('AMIRACLE_RELEASE'),
      'AMIRACLE_PUBLIC_INGEST_KEY': String.fromEnvironment('AMIRACLE_PUBLIC_INGEST_KEY'),
      'AMIRACLE_INGEST_ENDPOINT': String.fromEnvironment('AMIRACLE_INGEST_ENDPOINT'),
      'SENTRY_DSN': String.fromEnvironment('SENTRY_DSN'),
      'AMIRACLE_ENABLED': String.fromEnvironment('AMIRACLE_ENABLED'),
      'AMIRACLE_TRACE_SAMPLE_RATIO': String.fromEnvironment('AMIRACLE_TRACE_SAMPLE_RATIO'),
      'AMIRACLE_TRACE_PROPAGATION': String.fromEnvironment('AMIRACLE_TRACE_PROPAGATION'),
      'AMIRACLE_UMAMI_URL': String.fromEnvironment('AMIRACLE_UMAMI_URL'),
      'AMIRACLE_UMAMI_WEBSITE_ID': String.fromEnvironment('AMIRACLE_UMAMI_WEBSITE_ID'),
    };

ResolvedSettings resolveSettings(Map<String, String> defines, AMiracleMonitoringOptions options) {
  final warnings = <String>[];
  String? pick(String? code, String name) => _nonEmpty(code) ?? _nonEmpty(defines[name]);

  var app = pick(options.app, 'AMIRACLE_APP');
  if (app == null) {
    warnings.add('AMIRACLE_APP is not set; reporting as "flutter-app"');
    app = 'flutter-app';
  }
  final env = pick(options.env, 'AMIRACLE_ENV') ?? 'production';
  final release = pick(options.release, 'AMIRACLE_RELEASE');

  var enabled = true;
  if (options.enabled != null) {
    enabled = options.enabled!;
  } else if (_nonEmpty(defines['AMIRACLE_ENABLED']) case final raw?) {
    final parsed = _parseBool(raw);
    if (parsed == null) {
      warnings.add("AMIRACLE_ENABLED '$raw' is not true/false/1/0/yes/no; leaving monitoring on");
    } else {
      enabled = parsed;
    }
  }

  Uri? endpoint;
  final key = pick(options.publicIngestKey, 'AMIRACLE_PUBLIC_INGEST_KEY');
  final rawEndpoint = pick(options.ingestEndpoint, 'AMIRACLE_INGEST_ENDPOINT');
  if (rawEndpoint == null) {
    warnings.add('AMIRACLE_INGEST_ENDPOINT is not set; logs are not exported');
  } else if (key == null) {
    warnings.add('AMIRACLE_PUBLIC_INGEST_KEY is not set; logs are not exported');
  } else {
    endpoint = _checkEndpoint(rawEndpoint, warnings);
  }

  String? dsn;
  if (pick(options.sentryDsn, 'SENTRY_DSN') case final raw?) {
    dsn = normalizeDsn(raw);
    if (dsn == null) {
      warnings.add('SENTRY_DSN is not a valid DSN (https://<key>@<host>/<project>); errors are not reported');
    }
  }

  var ratio = options.traceSampleRatio;
  if (ratio == null) {
    if (_nonEmpty(defines['AMIRACLE_TRACE_SAMPLE_RATIO']) case final raw?) {
      ratio = double.tryParse(raw);
      if (ratio == null || ratio.isNaN || ratio < 0 || ratio > 1) {
        warnings.add("AMIRACLE_TRACE_SAMPLE_RATIO '$raw' is not a number from 0 to 1; recording every trace");
        ratio = null;
      }
    }
  } else if (ratio.isNaN || ratio < 0 || ratio > 1) {
    warnings.add('traceSampleRatio $ratio is not from 0 to 1; recording every trace');
    ratio = null;
  }

  final propagation = options.tracePropagation ?? _hostList(defines['AMIRACLE_TRACE_PROPAGATION']);

  Uri? umamiUrl;
  String? websiteId;
  final rawUmami = pick(options.umamiUrl, 'AMIRACLE_UMAMI_URL');
  final rawWebsite = pick(options.umamiWebsiteId, 'AMIRACLE_UMAMI_WEBSITE_ID');
  if (options.analytics != false && rawUmami != null && rawWebsite != null) {
    if (!uuidPattern.hasMatch(rawWebsite)) {
      warnings.add("AMIRACLE_UMAMI_WEBSITE_ID '$rawWebsite' is not a website id (a UUID); analytics is not sent");
    } else {
      umamiUrl = _checkUrl(rawUmami, 'AMIRACLE_UMAMI_URL', 'analytics is not sent', warnings);
      if (umamiUrl != null) {
        umamiUrl = umamiUrl.replace(path: umamiUrl.path.replaceAll(RegExp(r'/+$'), ''));
        websiteId = rawWebsite.toLowerCase();
      }
    }
  }

  final logsOn = enabled && endpoint != null;
  return ResolvedSettings._(
    app: app,
    env: env,
    release: release,
    ingestEndpoint: enabled ? endpoint : null,
    publicIngestKey: logsOn ? key : null,
    sentryDsn: enabled ? dsn : null,
    warnings: warnings,
    exportTraces: logsOn && options.traces != false,
    traceSampleRatio: ratio ?? 1.0,
    tracePropagation: enabled ? propagation : const [],
    umamiUrl: enabled ? umamiUrl : null,
    umamiWebsiteId: enabled && umamiUrl != null ? websiteId : null,
    events: options.events,
  );
}

List<String> _hostList(String? value) =>
    (value ?? '').split(',').map((h) => h.trim()).where((h) => h.isNotEmpty).toList();

/// The endpoint if usable. https is required, except to loopback and private network
/// addresses (a development stack, the Android emulator's 10.0.2.2), so that the key never
/// crosses the internet in clear text.
Uri? _checkEndpoint(String raw, List<String> warnings) =>
    _checkUrl(raw, 'AMIRACLE_INGEST_ENDPOINT', 'logs are not exported', warnings, why: 'the key would travel in clear text');

Uri? _checkUrl(String raw, String name, String consequence, List<String> warnings, {String why = 'the data would travel in clear text'}) {
  final uri = Uri.tryParse(raw);
  if (uri == null || !uri.hasScheme || uri.host.isEmpty || uri.hasQuery || uri.hasFragment || uri.userInfo.isNotEmpty ||
      (uri.scheme != 'https' && uri.scheme != 'http')) {
    warnings.add("$name '${_redact(raw)}' must be an absolute https URL with no user name, password or query; $consequence");
    return null;
  }
  if (uri.scheme == 'http' && !_isLocal(uri.host)) {
    warnings.add('$name must use https for a public host ($why); $consequence');
    return null;
  }
  return uri;
}

bool _isLocal(String host) {
  final h = host.toLowerCase();
  if (h == 'localhost' || h == '::1') return true;
  // Only a literal IPv4 address counts: a DNS name such as 127.0.0.1.example.com is public.
  final parts = h.split('.').map(int.tryParse).toList();
  if (parts.length != 4 || parts.any((p) => p == null || p < 0 || p > 255)) return false;
  final a = parts[0]!, b = parts[1]!;
  return a == 127 || a == 10 || (a == 192 && b == 168) || (a == 172 && b >= 16 && b <= 31);
}

/// The DSN in the shape Sentry accepts, or null: a trailing slash is removed; the public
/// key and project id must be present. Port of OptionsResolver.NormalizeDsn.
String? normalizeDsn(String dsn) {
  final trimmed = dsn.trim().replaceAll(RegExp(r'/+$'), '');
  final uri = Uri.tryParse(trimmed);
  if (uri == null || (uri.scheme != 'http' && uri.scheme != 'https') || uri.host.isEmpty) return null;
  final project = uri.pathSegments.where((s) => s.isNotEmpty).lastOrNull;
  if (uri.userInfo.isEmpty || project == null || uri.hasQuery || uri.hasFragment) return null;
  return trimmed;
}

String _redact(String value) {
  final scheme = value.indexOf('://');
  final at = value.indexOf('@');
  return scheme > 0 && at > scheme ? '${value.substring(0, scheme + 3)}****${value.substring(at)}' : value;
}

bool? _parseBool(String value) => switch (value.trim().toLowerCase()) {
      'true' || '1' || 'yes' || 'on' => true,
      'false' || '0' || 'no' || 'off' => false,
      _ => null,
    };

String? _nonEmpty(String? value) {
  final t = value?.trim();
  return t == null || t.isEmpty ? null : t;
}
