// What Sentry's beforeSend and beforeBreadcrumb do: exceptions go straight to GlitchTip, not
// through the Collector's rules, so the device applies them (port of sdks/js/src/core/sentry-scrub.ts).
import 'package:sentry_flutter/sentry_flutter.dart';

import 'core/anonymize.dart';
import 'core/bounded_scrub.dart';
import 'core/scrub.dart';

/// Headers worth keeping that do not identify the person by themselves.
const safeHeaders = {'host', 'user-agent', 'accept', 'accept-encoding', 'accept-language', 'content-type', 'content-length'};

SentryEvent? scrubEvent(SentryEvent event, Hint hint) {
  final message = event.message;
  if (message != null) {
    message.formatted = scrubText(message.formatted);
    // A template's parameters were already rendered into `formatted`; keeping them would
    // send the raw values alongside the masked text.
    message.params = null;
  }
  for (final ex in event.exceptions ?? const <SentryException>[]) {
    final value = ex.value;
    if (value != null) ex.value = scrubText(value);
  }

  final tags = event.tags;
  if (tags != null) {
    event.tags = {
      for (final e in tags.entries)
        if (!isSensitiveName(e.key)) e.key: scrubText(e.value),
    };
  }

  // ignore: deprecated_member_use
  final extra = event.extra;
  if (extra != null) {
    // ignore: deprecated_member_use
    event.extra = scrubBoundedRecord(extra);
  }

  // App code can set its own contexts; the typed ones (device, os, app...) are the SDK's.
  final contexts = event.contexts;
  for (final key in contexts.keys.toList()) {
    final value = contexts[key];
    if (value == null || _isTypedContext(value)) continue;
    // Anything else is app data, and Sentry would serialize an unknown object with toString().
    if (isSensitiveName(key)) {
      contexts.remove(key);
    } else {
      contexts[key] = scrubBounded(value);
    }
  }

  final request = event.request;
  if (request != null) {
    event.request = SentryRequest(
      method: request.method,
      url: request.url == null ? null : scrubText(_decode(request.url!)),
      queryString: request.queryString == null ? null : scrubText(_decode(request.queryString!)),
      headers: {
        for (final e in request.headers.entries)
          if (safeHeaders.contains(e.key.toLowerCase())) e.key: scrubText(e.value),
      },
      // Cookies, body and server env never leave the device.
    );
  }

  event.breadcrumbs = event.breadcrumbs?.map((b) => scrubBreadcrumb(b, Hint())).whereType<Breadcrumb>().toList();
  // Never the person: no user, no IP inferred from the request.
  event.user = null;
  return event;
}

/// Sentry's own context classes (device, os, runtimes, app...), which the SDK fills in.
bool _isTypedContext(Object value) =>
    value is SentryDevice ||
    value is SentryOperatingSystem ||
    value is SentryApp ||
    value is SentryBrowser ||
    value is SentryGpu ||
    value is SentryCulture ||
    value is SentryTraceContext ||
    value is SentryResponse ||
    value is SentryFeedback ||
    value is SentryFeatureFlags ||
    (value is List && value.isNotEmpty && value.every((e) => e is SentryRuntime));

/// Breadcrumb data keys that hold a URL or a route: anonymized, query removed.
const _locationKeys = {'url', 'to', 'from'};

/// A credential-named data key is dropped (not just masked); every other string is scrubbed.
Breadcrumb? scrubBreadcrumb(Breadcrumb? breadcrumb, Hint hint) {
  if (breadcrumb == null) return null;
  final message = breadcrumb.message;
  if (message != null) breadcrumb.message = scrubText(message);
  final data = breadcrumb.data;
  if (data != null) {
    breadcrumb.data = scrubBoundedRecord(data, valueFor: (key, value) {
      if (value is String) {
        final decoded = _decode(value);
        return capLength(scrubText(_locationKeys.contains(key) ? anonymizePath(decoded) : decoded));
      }
      return scrubBounded(value);
    });
  }
  return breadcrumb;
}

/// "Bearer%20abc" in a URL would slip past the patterns while encoded.
String _decode(String value) {
  try {
    return Uri.decodeComponent(value);
  } on ArgumentError {
    return value;
  } on FormatException {
    return value;
  }
}
