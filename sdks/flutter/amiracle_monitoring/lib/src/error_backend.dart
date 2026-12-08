// Where errors go: GlitchTip through the official Sentry SDK (design F1). Behind an
// interface so the facade can be tested without a device or a network.
import 'package:flutter/foundation.dart';
import 'package:sentry_flutter/sentry_flutter.dart';

import 'core/settings.dart';
import 'sentry_scrub.dart';

abstract interface class ErrorBackend {
  Future<void> start(ResolvedSettings settings);

  /// Reports one error and returns the event id, or null when nothing was sent.
  Future<String?> capture(Object error, StackTrace stack, String source);
}

/// The options this package sets on Sentry.
@visibleForTesting
void configureSentryOptions(SentryFlutterOptions o, ResolvedSettings settings) {
  o
    ..dsn = settings.sentryDsn
    ..release = settings.release
    ..environment = settings.env
    ..sendDefaultPii = false
    ..attachScreenshot = false
    ..attachViewHierarchy = false
    ..beforeSend = scrubEvent
    ..beforeBreadcrumb = scrubBreadcrumb
    ..debug = false
    // Release-health sessions are built by the native SDKs and never pass through the Dart
    // scrubbing; the platform does not use release health (review I4).
    ..enableAutoSessionTracking = false;
}

class SentryErrorBackend implements ErrorBackend {
  @override
  Future<void> start(ResolvedSettings settings) async {
    // Sentry installs its own FlutterError and PlatformDispatcher handlers. This package routes
    // errors itself (run() installs one set of handlers; an app with its own guard
    // calls errorSink), so Sentry's are taken back out: otherwise each crash would be reported
    // twice. Restoring the previous handlers works without knowing Sentry's internal class
    // names, which an obfuscated release build would rename.
    final flutterOnError = FlutterError.onError;
    final platformOnError = PlatformDispatcher.instance.onError;
    try {
      await SentryFlutter.init((o) => configureSentryOptions(o, settings));
    } finally {
      FlutterError.onError = flutterOnError;
      PlatformDispatcher.instance.onError = platformOnError;
    }
    Sentry.configureScope((scope) => scope.setTag('app', settings.app));
  }

  @override
  Future<String?> capture(Object error, StackTrace stack, String source) async {
    final id = await Sentry.captureException(error, stackTrace: stack, withScope: (scope) => scope.setTag('source', source));
    return id == const SentryId.empty() ? null : id.toString();
  }
}
