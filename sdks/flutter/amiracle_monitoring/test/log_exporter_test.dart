import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:amiracle_monitoring/src/core/log_exporter.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// A gate stand-in: records each request and answers with the next scripted response.
class Gate {
  final requests = <http.Request>[];
  final responses = <http.Response Function()>[];

  MockClient get client => MockClient((request) async {
        requests.add(request);
        return responses.isEmpty ? http.Response('', 200) : responses.removeAt(0)();
      });

  List<dynamic> records(int i) =>
      ((jsonDecode(requests[i].body) as Map)['resourceLogs'] as List).single['scopeLogs'].single['logRecords'] as List;
}

LogExporter exporter(Gate gate, {List<String>? log}) => LogExporter(
      endpoint: Uri.parse('https://ingest.example.com'),
      key: 'amk_pub_testkey',
      resource: {'service.name': 'demo-app', 'release': '1.0.0', 'os.name': 'android'},
      client: gate.client,
      log: log?.add,
    );

void main() {
  test('a record becomes valid OTLP JSON with severity, body, attributes and the resource', () {
    fakeAsync((async) {
      final gate = Gate();
      final e = exporter(gate);

      e.add(LogLevel.warning, 'sync retried', {'attempt': 3, 'ok': false, 'ratio': 0.5});
      async.elapse(LogExporter.tick);

      final request = gate.requests.single;
      expect(request.url.toString(), 'https://ingest.example.com/v1/logs');
      expect(request.headers['Authorization'], 'Bearer amk_pub_testkey');
      expect(request.headers['Content-Type'], startsWith('application/json'));
      final body = jsonDecode(request.body) as Map;
      final resource = (body['resourceLogs'] as List).single['resource']['attributes'] as List;
      expect(resource, contains(equals({'key': 'service.name', 'value': {'stringValue': 'demo-app'}})));
      final record = gate.records(0).single as Map;
      expect(record['severityNumber'], 13);
      expect(record['severityText'], 'WARN');
      expect(record['body'], {'stringValue': 'sync retried'});
      expect(record['attributes'], containsAll([
        {'key': 'attempt', 'value': {'intValue': '3'}},
        {'key': 'ok', 'value': {'boolValue': false}},
        {'key': 'ratio', 'value': {'doubleValue': 0.5}},
      ]));
      expect(int.parse(record['timeUnixNano'] as String), greaterThan(0));
      e.close();
    });
  });

  test('message and attributes are scrubbed before they are queued', () {
    fakeAsync((async) {
      final gate = Gate();
      final e = exporter(gate);

      e.add(LogLevel.error, 'failed for bob@example.com with ${'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'}',
          {'password': 'hunter2', 'note': 'Bearer abcdefghijkl'});
      async.elapse(LogExporter.tick);

      final body = gate.requests.single.body;
      expect(body, isNot(contains('bob@example.com')));
      expect(body, isNot(contains('eyJhbGci')));
      expect(body, isNot(contains('hunter2')));
      expect(body, isNot(contains('abcdefghijkl')));
      e.close();
    });
  });

  test('a huge message is capped at 16 KB', () {
    fakeAsync((async) {
      final gate = Gate();
      final e = exporter(gate);

      e.add(LogLevel.info, 'x' * (200 * 1024));
      async.elapse(LogExporter.tick);

      final body = (gate.records(0).single as Map)['body']['stringValue'] as String;
      expect(body.length, lessThan(17 * 1024));
      e.close();
    });
  });

  test('nothing is sent before the tick, then one batch goes out', () {
    fakeAsync((async) {
      final gate = Gate();
      final e = exporter(gate);
      e.add(LogLevel.info, 'one');
      async.elapse(const Duration(seconds: 4));
      expect(gate.requests, isEmpty);

      async.elapse(const Duration(seconds: 1));
      expect(gate.requests, hasLength(1));
      e.close();
    });
  });

  test('100 records go out at once without waiting for the tick', () {
    fakeAsync((async) {
      final gate = Gate();
      final e = exporter(gate);

      for (var i = 0; i < 100; i++) {
        e.add(LogLevel.info, 'r$i');
      }
      async.flushMicrotasks();

      expect(gate.requests, hasLength(1));
      expect(gate.records(0), hasLength(100));
      e.close();
    });
  });

  test('when offline the buffer is bounded: record 1,001 is dropped and counted, memory stays bounded', () {
    fakeAsync((async) {
      final gate = Gate();
      gate.responses.addAll(List.generate(1000, (_) => () => throw const SocketException('offline')));
      final e = exporter(gate);

      for (var i = 0; i < 1500; i++) {
        e.add(LogLevel.info, 'r$i');
        async.flushMicrotasks();
      }

      expect(e.pending, LogExporter.maxRecords);
      expect(e.dropped, 500);
      e.close();
    });
  });

  test('the byte bound applies as well as the record bound', () {
    fakeAsync((async) {
      final gate = Gate();
      gate.responses.addAll(List.generate(100, (_) => () => throw const SocketException('offline')));
      final e = exporter(gate);

      // Each record is about 16 KB after the cap, so the 1 MB bound is reached long before 1,000 records.
      for (var i = 0; i < 200; i++) {
        e.add(LogLevel.info, 'y' * (16 * 1024));
        async.flushMicrotasks();
      }

      expect(e.pending, lessThan(70));
      expect(e.dropped, greaterThan(130));
      e.close();
    });
  });

  test('after an outage the queue drains, records arriving in order', () {
    fakeAsync((async) {
      final gate = Gate();
      gate.responses.add(() => throw const SocketException('offline'));
      final e = exporter(gate);
      for (var i = 0; i < 250; i++) {
        e.add(LogLevel.info, 'r$i');
      }
      async.flushMicrotasks();
      expect(e.pending, 250);

      // Back online: full batches go out back to back (10 at most, within the public key's
      // burst of 20); the last partial batch waits for the next tick.
      async.elapse(LogExporter.minBackoff);
      async.flushMicrotasks();
      expect(e.pending, 50);
      async.elapse(LogExporter.tick);

      expect(e.pending, 0);
      final bodies = [for (var i = 1; i < gate.requests.length; i++) ...gate.records(i)];
      expect([for (final r in bodies) (r as Map)['body']['stringValue']], [for (var i = 0; i < 250; i++) 'r$i']);
      e.close();
    });
  });

  test('429 with Retry-After waits that long; the batch is kept', () {
    fakeAsync((async) {
      final gate = Gate();
      gate.responses.add(() => http.Response('', 429, headers: {'retry-after': '30'}));
      final e = exporter(gate);
      e.add(LogLevel.info, 'r');
      async.elapse(LogExporter.tick);
      expect(gate.requests, hasLength(1));

      async.elapse(const Duration(seconds: 29));
      expect(gate.requests, hasLength(1));
      async.elapse(const Duration(seconds: 1));
      expect(gate.requests, hasLength(2));
      expect(e.pending, 0);
      e.close();
    });
  });

  test('5xx backs off 5 s, 10 s, 20 s and is capped at 5 minutes', () {
    fakeAsync((async) {
      final gate = Gate();
      gate.responses.addAll(List.generate(12, (_) => () => http.Response('', 503)));
      final e = exporter(gate);
      e.add(LogLevel.info, 'r');
      async.elapse(LogExporter.tick); // attempt 1 fails at t=5
      final times = <Duration>[];
      var last = gate.requests.length;
      for (var s = 0; s < 1500; s++) {
        async.elapse(const Duration(seconds: 1));
        if (gate.requests.length != last) {
          last = gate.requests.length;
          times.add(async.elapsed);
        }
      }
      final gaps = [for (var i = 1; i < times.length; i++) times[i] - times[i - 1]];
      expect(times.first, const Duration(seconds: 10)); // 5 s after the first failure
      expect(gaps.take(3), [const Duration(seconds: 10), const Duration(seconds: 20), const Duration(seconds: 40)]);
      expect(gaps.every((g) => g <= LogExporter.maxBackoff), isTrue);
      expect(gaps.last, LogExporter.maxBackoff);
      e.close();
    });
  });

  test('401 stops export for the session, says so once, and never retries', () {
    fakeAsync((async) {
      final gate = Gate();
      final log = <String>[];
      gate.responses.add(() => http.Response('', 401));
      final e = exporter(gate, log: log);
      e.add(LogLevel.info, 'r');
      async.elapse(LogExporter.tick);

      e.add(LogLevel.info, 'later');
      async.elapse(const Duration(minutes: 30));

      expect(gate.requests, hasLength(1));
      expect(e.stopped, isTrue);
      expect(log.where((l) => l.contains('401')), hasLength(1));
      e.close();
    });
  });

  test('a batch the gate can never accept (413) is dropped, and the next one still goes', () {
    fakeAsync((async) {
      final gate = Gate();
      gate.responses.add(() => http.Response('', 413));
      final e = exporter(gate);
      e.add(LogLevel.info, 'a');
      async.elapse(LogExporter.tick);
      e.add(LogLevel.info, 'b');
      async.elapse(LogExporter.tick);

      expect(gate.requests, hasLength(2));
      expect(e.dropped, 1);
      e.close();
    });
  });

  test('a network exception never surfaces to the caller', () {
    fakeAsync((async) {
      final gate = Gate();
      gate.responses.add(() => throw const SocketException('boom'));
      final e = exporter(gate);

      expect(() {
        e.add(LogLevel.info, 'r');
        async.elapse(LogExporter.tick);
      }, returnsNormally);
      expect(e.pending, 1);
      e.close();
    });
  });

  test('flush sends what is queued; close is idempotent and stops sending', () {
    fakeAsync((async) {
      final gate = Gate();
      final e = exporter(gate);
      e.add(LogLevel.info, 'a');
      unawaited(e.flush());
      async.flushMicrotasks();
      expect(gate.requests, hasLength(1));

      e.close();
      e.close();
      e.add(LogLevel.info, 'b');
      async.elapse(const Duration(minutes: 1));
      expect(gate.requests, hasLength(1));
    });
  });
}
