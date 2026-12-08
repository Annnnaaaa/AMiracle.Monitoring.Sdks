import 'dart:async';
import 'dart:ui';

import 'package:flutter/foundation.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/widgets.dart';
import 'package:http/http.dart' as http;

import 'analytics.dart';
import 'core/log_exporter.dart';
import 'core/settings.dart';
import 'core/span_exporter.dart';
import 'core/trace.dart';
import 'error_backend.dart';
import 'screens.dart';

/// The signature of an app's own error sink, e.g. `ErrorReporter.sink = AMiracleMonitoring.errorSink`.
typedef MonitoringErrorSink = void Function(Object error, StackTrace stack, String source);

/// AMiracle.Monitoring for a Flutter app. Every method is safe to call at any time: before
/// [init], without configuration, or after a failure, it does nothing and never throws.
abstract final class AMiracleMonitoring {
  static _Session? _session;
  static Completer<void>? _starting;

  @visibleForTesting
  static ErrorBackend Function() errorBackendFactory = SentryErrorBackend.new;
  @visibleForTesting
  static http.Client? httpClient;
  @visibleForTesting
  static Map<String, String> Function() defines = compileTimeDefines;
  @visibleForTesting
  static void Function(String) console = debugPrint;

  /// Whether this is a web build; a test can set it. A native key cannot pass the browser's
  /// CORS preflight at the gate, so the gate exporters (logs, traces) are not started on the web.
  @visibleForTesting
  static bool isWeb = kIsWeb;

  /// Starts monitoring, for an app that already routes its own uncaught errors (and then
  /// passes them to [errorSink]). A second call does nothing (hot restart runs `main` again).
  static Future<void> init({AMiracleMonitoringOptions options = const AMiracleMonitoringOptions()}) async {
    if (_starting != null) return _starting!.future;
    final starting = _starting = Completer<void>();
    try {
      // An app may call init first thing in main, before runApp: the lifecycle observer needs
      // the binding, and without it the whole session would fail to start.
      WidgetsFlutterBinding.ensureInitialized();
      final startedAt = DateTime.now().microsecondsSinceEpoch * 1000;
      _session = await _Session.start(resolveSettings(defines(), options), startedAt);
    } catch (e) {
      console('amiracle_monitoring: could not start ($e); monitoring is off');
    } finally {
      starting.complete();
    }
  }

  /// Starts monitoring and runs [app] with every uncaught error reported: Flutter framework
  /// errors, platform-dispatcher errors and errors in the app's zone.
  static Future<void> run(Future<void> Function() app, {AMiracleMonitoringOptions options = const AMiracleMonitoringOptions()}) {
    final done = Completer<void>();
    runZonedGuarded(() async {
      WidgetsFlutterBinding.ensureInitialized();
      await init(options: options);
      final previous = FlutterError.onError;
      FlutterError.onError = (details) {
        previous?.call(details); // keeps the console output and red screen a developer relies on
        errorSink(details.exception, details.stack ?? StackTrace.current, 'flutter');
      };
      PlatformDispatcher.instance.onError = (error, stack) {
        errorSink(error, stack, 'platform');
        return true;
      };
      try {
        await app();
      } finally {
        // The error itself still reaches the zone handler; the caller is not left waiting.
        if (!done.isCompleted) done.complete();
      }
    }, (error, stack) => errorSink(error, stack, 'zone'));
    return done.future;
  }

  /// Hand this to an app's own error routing. Never throws.
  static MonitoringErrorSink get errorSink => (error, stack, source) {
        try {
          unawaited(captureError(error, stack, source: source).catchError((Object _) {}));
        } catch (_) {
          // Reporting must never be the thing that takes the app down.
        }
      };

  /// Reports an error to GlitchTip and records it in the logs, linked by the event id.
  static Future<void> captureError(Object error, StackTrace stack, {String source = 'handled'}) async {
    final s = _session;
    if (s == null) return;
    try {
      final eventId = await s.errors?.capture(error, stack, source);
      s.logs?.add(LogLevel.error, '$source: ${error.runtimeType}: $error', {
        'exception.type': error.runtimeType.toString(),
        'exception.stacktrace': stack.toString(),
        'error.source': source,
        'sentry.event_id': ?eventId,
      }, s.traceContext);
    } catch (_) {
      // As above: never into the app.
    }
  }

  static void log(LogLevel level, String message, [Map<String, Object?> attributes = const {}]) {
    try {
      final s = _session;
      s?.logs?.add(level, message, attributes, s.traceContext);
    } catch (_) {}
  }

  /// Usage analytics to Umami: [event] on the current screen, with primitive [properties]
  /// (others are dropped). Does nothing without AMIRACLE_UMAMI_URL and AMIRACLE_UMAMI_WEBSITE_ID,
  /// or for a name outside `events` when the app gave that list.
  static void track(String event, [Map<String, Object?> properties = const {}]) {
    try {
      _session?.analytics?.track(event, properties);
    } catch (_) {}
  }

  /// A package:http client that records each call under the current screen and sends
  /// `traceparent` to the hosts in AMIRACLE_TRACE_PROPAGATION. Before [init], or with
  /// monitoring off, it behaves exactly like [inner].
  static http.Client tracingClient([http.Client? inner]) => TracingClient(inner ?? http.Client(), () => _session?.tracer);

  /// For an HTTP client the package does not wrap (dio): headers to add to a request to [uri].
  /// `traceparent` when [uri]'s host is on the propagation list and a screen is open; otherwise empty.
  static Map<String, String> traceHeaders(Uri uri) {
    try {
      return _session?.tracer?.headersFor(uri) ?? const {};
    } catch (_) {
      return const {};
    }
  }

  /// Add to the app's navigator (`MaterialApp(navigatorObservers: [AMiracleMonitoring.navigatorObserver])`,
  /// or go_router's `observers`) to record screen visits and send page views. A new observer on
  /// each read: a navigator observer belongs to one navigator.
  static NavigatorObserver get navigatorObserver => ScreenObserver(() => _session?.screens);

  /// Sends queued logs, spans and analytics now.
  static Future<void> flush() async {
    try {
      await _session?.flush();
    } catch (_) {}
  }

  @visibleForTesting
  static void resetForTest() {
    _session?.close();
    _session = null;
    _starting = null;
    isWeb = kIsWeb;
  }

  @visibleForTesting
  static LogExporter? get debugLogs => _session?.logs;
}

class _Session with WidgetsBindingObserver {
  _Session._(this.logs, this.errors, this.spans, this.tracer, this.analytics, this.screens);

  final LogExporter? logs;
  final ErrorBackend? errors;
  final SpanExporter? spans;
  final Tracer? tracer;
  final Analytics? analytics;
  final ScreenTracker? screens;
  Span? _appStart;

  /// The open screen visit, for log records written during it.
  (String, String)? get traceContext {
    final span = tracer?.current;
    return span == null ? null : (span.traceId, span.spanId);
  }

  static Future<_Session> start(ResolvedSettings s, int startedAt) async {
    for (final w in s.warnings) {
      AMiracleMonitoring.console('amiracle_monitoring: $w');
    }
    final resource = <String, Object>{
      'service.name': s.app,
      'deployment.environment.name': s.env,
      'service.version': ?s.release,
      'release': ?s.release,
      'os.name': defaultTargetPlatform.name,
      'telemetry.sdk.name': 'amiracle_monitoring',
    };
    // A browser always preflights a POST that carries Authorization, and a native key's app has
    // no origins, so the gate refuses the preflight: nothing would ever arrive, and the exporter
    // would retry for as long as the tab is open (review I5). Errors and analytics are unaffected.
    final gate = s.exportLogs && !AMiracleMonitoring.isWeb;
    if (s.exportLogs && AMiracleMonitoring.isWeb) {
      AMiracleMonitoring.console('amiracle_monitoring: web builds need a browser key bound to their origin; logs and traces are off');
    }
    LogExporter? logs;
    SpanExporter? spans;
    Analytics? analytics;
    try {
      logs = gate
          ? LogExporter(
              endpoint: s.ingestEndpoint!,
              key: s.publicIngestKey!,
              resource: resource,
              client: AMiracleMonitoring.httpClient,
              log: AMiracleMonitoring.console,
            )
          : null;
      spans = gate && s.exportTraces
          ? SpanExporter(
              endpoint: s.ingestEndpoint!,
              key: s.publicIngestKey!,
              resource: resource,
              client: AMiracleMonitoring.httpClient,
              log: AMiracleMonitoring.console,
            )
          : null;
      // A tracer also without export: propagating traceparent alone still joins the device's
      // requests to the backend's traces.
      final tracer = spans != null || s.tracePropagation.isNotEmpty
          ? Tracer(sampleRatio: s.traceSampleRatio, export: spans?.add, propagation: PropagationList(s.tracePropagation))
          : null;
      analytics = s.sendAnalytics
          ? Analytics(
              url: s.umamiUrl!,
              websiteId: s.umamiWebsiteId!,
              app: s.app,
              events: s.events,
              client: AMiracleMonitoring.httpClient ?? http.Client(),
              ownsClient: AMiracleMonitoring.httpClient == null,
              userAgent: analyticsUserAgent(defaultTargetPlatform),
              language: PlatformDispatcher.instance.locale.toLanguageTag(),
              screen: _screenSize,
              log: AMiracleMonitoring.console,
            )
          : null;
      // Screens open visits whenever there is a tracer (for propagation even without export) and
      // send page views when analytics is on.
      final screens = tracer != null || analytics != null ? ScreenTracker(tracer: tracer, onScreen: analytics?.pageView) : null;

      // Sentry in its own try: a failure there must not take logs and traces down with it.
      ErrorBackend? errors;
      if (s.reportErrors) {
        try {
          final backend = AMiracleMonitoring.errorBackendFactory();
          await backend.start(s);
          errors = backend;
        } catch (e) {
          AMiracleMonitoring.console('amiracle_monitoring: errors are not reported (Sentry could not start: $e)');
        }
      }
      AMiracleMonitoring.console('amiracle_monitoring: ${s.app}/${s.env}: '
          'logs ${logs != null ? 'to ${s.ingestEndpoint}' : 'off'}, errors ${errors != null ? 'to GlitchTip' : 'off'}, '
          'traces ${spans != null ? 'on' : 'off'}'
          '${s.tracePropagation.isNotEmpty ? ' (traceparent to ${s.tracePropagation.join(', ')})' : ''}, '
          'analytics ${analytics != null ? 'to ${s.umamiUrl}' : 'off'}');

      final session = _Session._(logs, errors, spans, tracer, analytics, screens);
      if (logs != null || screens != null) WidgetsBinding.instance.addObserver(session);
      if (spans != null) {
        SchedulerBinding.instance.addTimingsCallback(session._onFrames);
        session._startAppSpan(startedAt);
      }
      return session;
    } catch (_) {
      // Never leave an exporter's periodic timer running for a session that was abandoned.
      logs?.close();
      spans?.close();
      analytics?.close();
      rethrow;
    }
  }

  static String? _screenSize() {
    final views = PlatformDispatcher.instance.views;
    if (views.isEmpty) return null;
    final size = views.first.physicalSize / views.first.devicePixelRatio;
    return '${size.width.round()}x${size.height.round()}';
  }

  /// `app start`: from init to the first rasterized frame (decision V4). Skipped when the first
  /// frame was already on screen before init: the number would mean nothing.
  void _startAppSpan(int startedAt) {
    final binding = WidgetsBinding.instance;
    if (binding.firstFrameRasterized) return;
    final span = _appStart = tracer!.startSpan('app start', attributes: {'app.start.from': 'init'});
    unawaited(binding.waitUntilFirstFrameRasterized.then((_) {
      final ms = (DateTime.now().microsecondsSinceEpoch * 1000 - startedAt) ~/ 1000000;
      span
        ..setAttribute('app.start.ms', ms)
        ..end();
    }));
  }

  void _onFrames(List<FrameTiming> timings) => screens?.onFrames(timings);

  Future<void> flush() async {
    await Future.wait([
      if (logs != null) logs!.flush(),
      if (spans != null) spans!.flush(),
      if (analytics != null) analytics!.idle,
    ]);
  }

  /// A paused app may be killed without warning: end the screen visit and send what is queued
  /// while there is time.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused || state == AppLifecycleState.detached) {
      screens?.pause();
      unawaited(flush().catchError((Object _) {}));
    } else if (state == AppLifecycleState.resumed) {
      screens?.resume();
    }
  }

  void close() {
    WidgetsBinding.instance.removeObserver(this);
    if (spans != null) SchedulerBinding.instance.removeTimingsCallback(_onFrames);
    screens?.close();
    _appStart?.end();
    logs?.close();
    spans?.close();
    analytics?.close();
  }
}
