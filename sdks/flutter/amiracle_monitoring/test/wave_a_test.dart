// Review fixes I4, I5 and M4.
import 'dart:convert';

import 'package:amiracle_monitoring/amiracle_monitoring.dart';
import 'package:amiracle_monitoring/src/core/settings.dart';
import 'package:amiracle_monitoring/src/error_backend.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sentry_flutter/sentry_flutter.dart';

class _Errors implements ErrorBackend {
  int starts = 0;
  bool failToStart = false;

  @override
  Future<void> start(ResolvedSettings settings) async {
    starts++;
    if (failToStart) throw StateError('sentry init failed');
  }

  @override
  Future<String?> capture(Object error, StackTrace stack, String source) async => null;
}

const _website = '0b0f1c2e-1111-4222-8333-444455556666';
const _configured = {
  'AMIRACLE_APP': 'demo-app',
  'AMIRACLE_ENV': 'production',
  'AMIRACLE_PUBLIC_INGEST_KEY': 'amk_pub_abcdefghijklmnopqrstuvwxyz012345',
  'AMIRACLE_INGEST_ENDPOINT': 'https://ingest.example.com',
  'SENTRY_DSN': 'https://0123456789abcdef0123456789abcdef@errors-ingest.example.com/3',
  'AMIRACLE_UMAMI_URL': 'https://stats-ingest.example.com',
  'AMIRACLE_UMAMI_WEBSITE_ID': _website,
};

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late _Errors errors;
  late List<http.Request> sent;
  late List<String> console;

  setUp(() {
    errors = _Errors();
    sent = [];
    console = [];
    AMiracleMonitoring.resetForTest();
    AMiracleMonitoring.errorBackendFactory = () => errors;
    AMiracleMonitoring.httpClient = MockClient((r) async {
      sent.add(r);
      return http.Response('{}', 200);
    });
    AMiracleMonitoring.defines = () => _configured;
    AMiracleMonitoring.console = console.add;
  });

  tearDown(AMiracleMonitoring.resetForTest);

  group('I5: web builds', () {
    test('with a native key, logs and traces are not started on the web; one warning says why', () async {
      AMiracleMonitoring.isWeb = true;
      await AMiracleMonitoring.init();

      AMiracleMonitoring.log(LogLevel.info, 'hello');
      AMiracleMonitoring.track('quiz_done');
      await AMiracleMonitoring.flush();

      expect(AMiracleMonitoring.debugLogs, isNull);
      expect(sent.where((r) => r.url.host == 'ingest.example.com'), isEmpty);
      expect(console.where((l) => l.contains('web builds need a browser key bound to their origin; logs and traces are off')), hasLength(1));
      expect(console.where((l) => l.contains('logs off')), isNotEmpty, reason: 'the start line says logs are off');
      // Errors and analytics are unaffected.
      expect(errors.starts, 1);
      expect(sent.where((r) => r.url.path == '/api/send'), hasLength(1));
    });

    test('off the web the same settings start logs and traces, with no web warning', () async {
      AMiracleMonitoring.isWeb = false;
      await AMiracleMonitoring.init();

      AMiracleMonitoring.log(LogLevel.info, 'hello');
      await AMiracleMonitoring.flush();

      expect(AMiracleMonitoring.debugLogs, isNotNull);
      expect(sent.where((r) => r.url.path == '/v1/logs'), hasLength(1));
      expect(console.where((l) => l.contains('web builds')), isEmpty);
    });

    test('no web warning when nothing would have been exported', () async {
      AMiracleMonitoring.isWeb = true;
      AMiracleMonitoring.defines = () => const {'SENTRY_DSN': 'https://0123456789abcdef0123456789abcdef@errors-ingest.example.com/3'};
      await AMiracleMonitoring.init();

      expect(console.where((l) => l.contains('web builds')), isEmpty);
    });
  });

  group('M4: a failed start', () {
    test('Sentry failing leaves logs and traces running, with one warning', () async {
      errors.failToStart = true;
      await AMiracleMonitoring.init();

      expect(AMiracleMonitoring.debugLogs, isNotNull);
      AMiracleMonitoring.log(LogLevel.info, 'still here');
      await AMiracleMonitoring.flush();

      final logs = [
        for (final r in sent.where((r) => r.url.path == '/v1/logs'))
          for (final l in ((jsonDecode(r.body) as Map)['resourceLogs'] as List).single['scopeLogs'].single['logRecords'] as List) l,
      ];
      expect(logs, hasLength(1));
      expect(console.where((l) => l.contains('errors are not reported') && l.contains('sentry init failed')), hasLength(1));
      expect(console.where((l) => l.contains('monitoring is off')), isEmpty);
      expect(console.last, contains('errors off'));
    });

    testWidgets('a start that fails after the exporters exist leaves no timer behind', (tester) async {
      // The start line is the last step of a session; failing there is a failure after the
      // exporters (each with a periodic timer) were created.
      AMiracleMonitoring.console = (m) {
        if (m.startsWith('amiracle_monitoring: demo-app/')) throw StateError('console broke');
        console.add(m);
      };
      final started = AMiracleMonitoring.init();
      await tester.pump();
      await started;

      expect(AMiracleMonitoring.debugLogs, isNull);
      expect(console.where((l) => l.contains('monitoring is off')), hasLength(1));
      // testWidgets fails the test when a Timer is still pending here.
    });
  });

  group('I4: native Sentry options', () {
    test('release-health session tracking is off; the other options are not touched', () {
      final options = SentryFlutterOptions();
      final nativeBreadcrumbs = options.enableAutoNativeBreadcrumbs;
      final anr = options.anrEnabled;

      configureSentryOptions(options, resolveSettings(_configured, const AMiracleMonitoringOptions()));

      expect(options.enableAutoSessionTracking, isFalse);
      expect(options.dsn, _configured['SENTRY_DSN']);
      expect(options.sendDefaultPii, isFalse);
      expect(options.enableAutoNativeBreadcrumbs, nativeBreadcrumbs);
      expect(options.anrEnabled, anr);
    });
  });
}
