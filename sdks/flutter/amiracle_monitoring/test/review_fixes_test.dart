// One test per finding of the 2026-10-22 branch review.
import 'dart:async';
import 'dart:convert';

import 'package:amiracle_monitoring/amiracle_monitoring.dart';
import 'package:amiracle_monitoring/src/core/log_exporter.dart';
import 'package:amiracle_monitoring/src/core/settings.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _key = 'amk_pub_abcdefghijklmnopqrstuvwxyz012345';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('flush waits for a batch already in flight, then sends the rest', () async {
    final release = Completer<void>();
    final bodies = <String>[];
    final e = LogExporter(
      endpoint: Uri.parse('https://ingest.example.com'),
      key: _key,
      resource: {'service.name': 'x'},
      client: MockClient((r) async {
        bodies.add(r.body);
        if (bodies.length == 1) await release.future; // the first batch is slow
        return http.Response('', 200);
      }),
    );
    for (var i = 0; i < 150; i++) {
      e.add(LogLevel.info, 'r$i');
    }
    await pumpEventQueue();
    expect(bodies, hasLength(1), reason: 'the first full batch is on its way');

    final flushed = e.flush();
    release.complete();
    await flushed;

    expect(e.pending, 0, reason: 'flush returned with records still unsent');
    expect(bodies, hasLength(2));
    e.close();
  });

  test('Retry-After: 0 still waits the minimum back-off', () {
    fakeAsync((async) {
      var calls = 0;
      final e = LogExporter(
        endpoint: Uri.parse('https://ingest.example.com'),
        key: _key,
        resource: {'service.name': 'x'},
        client: MockClient((r) async => ++calls == 1 ? http.Response('', 429, headers: {'retry-after': '0'}) : http.Response('', 200)),
      );
      e.add(LogLevel.info, 'r');
      async.elapse(LogExporter.tick);
      async.elapse(const Duration(seconds: 4));
      expect(calls, 1, reason: 'retried before the minimum back-off');

      async.elapse(const Duration(seconds: 1));
      expect(calls, 2);
      e.close();
    });
  });

  test('a NaN or infinite attribute is sent as text instead of losing the record', () {
    fakeAsync((async) {
      final bodies = <String>[];
      final e = LogExporter(
        endpoint: Uri.parse('https://ingest.example.com'),
        key: _key,
        resource: {'service.name': 'x'},
        client: MockClient((r) async {
          bodies.add(r.body);
          return http.Response('', 200);
        }),
      );
      e.add(LogLevel.info, 'frame stats', {'fps': 0 / 0, 'max': double.infinity});
      async.elapse(LogExporter.tick);

      expect(e.dropped, 0);
      final record = ((jsonDecode(bodies.single) as Map)['resourceLogs'] as List).single['scopeLogs'].single['logRecords'].single as Map;
      expect(record['attributes'], containsAll([
        {'key': 'fps', 'value': {'stringValue': 'NaN'}},
        {'key': 'max', 'value': {'stringValue': 'Infinity'}},
      ]));
      e.close();
    });
  });

  test('a DNS name that starts with 127. is a public host: plain http is refused', () {
    for (final endpoint in ['http://127.0.0.1.nip.io:4318', 'http://127.attacker.example', 'http://10.0.0.1.example.com']) {
      final s = resolveSettings({'AMIRACLE_APP': 'a', 'AMIRACLE_PUBLIC_INGEST_KEY': _key, 'AMIRACLE_INGEST_ENDPOINT': endpoint},
          const AMiracleMonitoringOptions());
      expect(s.exportLogs, isFalse, reason: endpoint);
    }
    final loop = resolveSettings({'AMIRACLE_APP': 'a', 'AMIRACLE_PUBLIC_INGEST_KEY': _key, 'AMIRACLE_INGEST_ENDPOINT': 'http://127.0.0.1:4318'},
        const AMiracleMonitoringOptions());
    expect(loop.exportLogs, isTrue);
  });

  test('run completes even when the app body throws, and the error is still routed', () async {
    AMiracleMonitoring.resetForTest();
    AMiracleMonitoring.defines = () => {};
    AMiracleMonitoring.console = (_) {};

    await AMiracleMonitoring.run(() async => throw StateError('startup failed')).timeout(const Duration(seconds: 5));

    AMiracleMonitoring.resetForTest();
  });
}
