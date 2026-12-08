import 'dart:convert';

import 'package:amiracle_monitoring/amiracle_monitoring.dart';
import 'package:amiracle_monitoring/src/core/settings.dart';
import 'package:amiracle_monitoring/src/error_backend.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

class FakeErrors implements ErrorBackend {
  final captured = <(Object, String)>[];
  int starts = 0;
  bool throwOnCapture = false;

  @override
  Future<void> start(ResolvedSettings settings) async => starts++;

  @override
  Future<String?> capture(Object error, StackTrace stack, String source) async {
    if (throwOnCapture) throw StateError('sentry not ready');
    captured.add((error, source));
    return 'event-${captured.length}';
  }
}

const _configured = {
  'AMIRACLE_APP': 'demo-app',
  'AMIRACLE_ENV': 'production',
  'AMIRACLE_RELEASE': '1.0.0+2',
  'AMIRACLE_PUBLIC_INGEST_KEY': 'amk_pub_abcdefghijklmnopqrstuvwxyz012345',
  'AMIRACLE_INGEST_ENDPOINT': 'https://ingest.example.com',
  'SENTRY_DSN': 'https://0123456789abcdef0123456789abcdef@errors-ingest.example.com/3',
};

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late FakeErrors errors;
  late List<http.Request> sent;
  late List<String> console;

  setUp(() {
    errors = FakeErrors();
    sent = [];
    console = [];
    AMiracleMonitoring.resetForTest();
    AMiracleMonitoring.errorBackendFactory = () => errors;
    AMiracleMonitoring.httpClient = MockClient((r) async {
      sent.add(r);
      return http.Response('', 200);
    });
    AMiracleMonitoring.defines = () => _configured;
    AMiracleMonitoring.console = console.add;
  });

  tearDown(AMiracleMonitoring.resetForTest);

  List<Map<String, dynamic>> sentRecords() => [
        for (final r in sent)
          for (final rec in ((jsonDecode(r.body) as Map)['resourceLogs'] as List).single['scopeLogs'].single['logRecords'] as List)
            rec as Map<String, dynamic>,
      ];

  test('init twice starts one session (hot restart runs main again)', () async {
    await AMiracleMonitoring.init();
    final first = AMiracleMonitoring.debugLogs;
    await AMiracleMonitoring.init();

    expect(errors.starts, 1);
    expect(AMiracleMonitoring.debugLogs, same(first));
  });

  test('concurrent init calls also start one session', () async {
    await Future.wait([AMiracleMonitoring.init(), AMiracleMonitoring.init(), AMiracleMonitoring.init()]);

    expect(errors.starts, 1);
  });

  test('one console line says what is on', () async {
    await AMiracleMonitoring.init();

    expect(console.where((l) => l.contains('demo-app/production') && l.contains('logs to') && l.contains('GlitchTip')), hasLength(1));
  });

  test('without configuration nothing starts and every call is a harmless no-op', () async {
    AMiracleMonitoring.defines = () => {};
    await AMiracleMonitoring.init();

    AMiracleMonitoring.log(LogLevel.info, 'hello');
    await AMiracleMonitoring.captureError(StateError('x'), StackTrace.current);
    AMiracleMonitoring.errorSink(StateError('y'), StackTrace.current, 'zone');
    await AMiracleMonitoring.flush();

    expect(errors.starts, 0);
    expect(sent, isEmpty);
    expect(console.where((l) => l.contains('logs off') && l.contains('errors off')), hasLength(1));
  });

  test('calls before init are harmless', () async {
    AMiracleMonitoring.log(LogLevel.info, 'early');
    await AMiracleMonitoring.captureError(StateError('early'), StackTrace.current);
    AMiracleMonitoring.track('opened');

    expect(sent, isEmpty);
    expect(errors.captured, isEmpty);
  });

  test('errorSink reports to GlitchTip with the source and logs the error with the event id', () async {
    await AMiracleMonitoring.init();

    AMiracleMonitoring.errorSink(StateError('boom'), StackTrace.current, 'zone');
    await pumpEventQueue();
    await AMiracleMonitoring.flush();

    expect(errors.captured.single.$2, 'zone');
    final record = sentRecords().single;
    expect(record['severityText'], 'ERROR');
    expect(record['body']['stringValue'], contains('StateError'));
    final attributes = {for (final a in record['attributes'] as List) a['key']: a['value']['stringValue']};
    expect(attributes['error.source'], 'zone');
    expect(attributes['sentry.event_id'], 'event-1');
  });

  test('an exception inside the error backend is swallowed', () async {
    await AMiracleMonitoring.init();
    errors.throwOnCapture = true;

    expect(() => AMiracleMonitoring.errorSink(StateError('boom'), StackTrace.current, 'zone'), returnsNormally);
    await pumpEventQueue();
    await expectLater(AMiracleMonitoring.captureError(StateError('again'), StackTrace.current), completes);
  });

  test('errorSink has exactly the signature of an app-level ErrorSink', () {
    void Function(Object error, StackTrace stack, String source) sink = AMiracleMonitoring.errorSink;
    expect(sink, isNotNull);
  });

  test('log goes out scrubbed, with the resource identity', () async {
    await AMiracleMonitoring.init();

    AMiracleMonitoring.log(LogLevel.info, 'signed in bob@example.com', {'token': 'secret-value'});
    await AMiracleMonitoring.flush();

    final body = sent.single.body;
    expect(body, isNot(contains('bob@example.com')));
    expect(body, isNot(contains('secret-value')));
    expect(body, contains('"service.name"'));
    expect(body, contains('1.0.0+2'));
  });

  test('track is a no-op that never throws', () async {
    await AMiracleMonitoring.init();

    expect(() => AMiracleMonitoring.track('reward_redeemed', {'kind': 'star', 'object': Object()}), returnsNormally);
    expect(sent, isEmpty);
  });

  testWidgets('a paused app flushes its logs', (tester) async {
    await AMiracleMonitoring.init();
    AMiracleMonitoring.log(LogLevel.info, 'before pause');
    expect(sent, isEmpty);

    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    await tester.pump();

    expect(sent, hasLength(1));
    AMiracleMonitoring.resetForTest(); // a widget test must end with no timers left running
  });

  test('run routes framework, platform-dispatcher and zone errors to GlitchTip, once each', () async {
    final previousFlutter = FlutterError.onError;
    final previousPlatform = PlatformDispatcher.instance.onError;
    final presented = <FlutterErrorDetails>[];
    FlutterError.onError = presented.add;
    try {
      await AMiracleMonitoring.run(() async {
        FlutterError.reportError(FlutterErrorDetails(exception: StateError('framework')));
        PlatformDispatcher.instance.onError!(StateError('platform'), StackTrace.current);
        Future<void>.error(StateError('zone'));
      });
      await pumpEventQueue();

      expect(errors.captured.map((c) => c.$2), containsAll(['flutter', 'platform', 'zone']));
      expect(errors.captured, hasLength(3));
      expect(presented, hasLength(1), reason: 'the previous handler still runs');
    } finally {
      FlutterError.onError = previousFlutter;
      PlatformDispatcher.instance.onError = previousPlatform;
    }
  });
}
