import 'dart:convert';
import 'dart:math';

import 'package:amiracle_monitoring/src/core/anonymize.dart';
import 'package:amiracle_monitoring/src/core/trace.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

final _traceparent = RegExp(r'^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$');

void main() {
  group('anonymizePath', () {
    test('UUIDs and numbers of 6+ digits become :id; the query and fragment are dropped', () {
      expect(anonymizePath('/child/123456/tooth/12345?name=Ann#x'), '/child/:id/tooth/12345');
      expect(anonymizePath('/family/0b0f1c2e-1111-4222-8333-444455556666/join'), '/family/:id/join');
      expect(anonymizePath('settings'), 'settings');
      expect(anonymizePath(''), '');
    });
  });

  test('a span name is scrubbed on export, whoever set it (review I2)', () {
    final spans = <SpanRecord>[];
    final tracer = Tracer(sampleRatio: 1, random: Random(1), export: spans.add);

    tracer.startSpan('GET /users/bob@example.com').end();

    expect(spans.single.name, 'GET /users/****');
  });

  group('propagation allow-list', () {
    final list = PropagationList(['api.demo.example', 'localhost']);

    test('exact host, any port, http or https', () {
      expect(list.allows(Uri.parse('https://api.demo.example/v1/x')), isTrue);
      expect(list.allows(Uri.parse('http://api.demo.example:8080/v1/x')), isTrue);
      expect(list.allows(Uri.parse('http://localhost:5000/')), isTrue);
      expect(list.allows(Uri.parse('https://API.demo.example/')), isTrue);
    });

    test('no suffix or prefix match, no other scheme, nothing when empty', () {
      expect(list.allows(Uri.parse('https://evil-api.demo.example/')), isFalse);
      expect(list.allows(Uri.parse('https://api.demo.example.evil.com/')), isFalse);
      expect(list.allows(Uri.parse('https://demo.example/')), isFalse);
      expect(list.allows(Uri.parse('ws://api.demo.example/')), isFalse);
      expect(PropagationList(const []).allows(Uri.parse('https://api.demo.example/')), isFalse);
    });
  });

  group('tracer', () {
    test('a root span starts a trace; a child keeps its trace id and points at its parent', () {
      final tracer = Tracer(sampleRatio: 1, random: Random(1));
      final root = tracer.startSpan('screen home');
      final child = tracer.startSpan('HTTP GET', parent: root, kind: SpanKind.client);

      expect(root.traceId, matches(RegExp(r'^[0-9a-f]{32}$')));
      expect(root.spanId, matches(RegExp(r'^[0-9a-f]{16}$')));
      expect(root.parentSpanId, isNull);
      expect(child.traceId, root.traceId);
      expect(child.parentSpanId, root.spanId);
      expect(child.spanId, isNot(root.spanId));
    });

    test('traceparent: version 00, trace id, span id, sampled flag', () {
      final tracer = Tracer(sampleRatio: 1, random: Random(1));
      final span = tracer.startSpan('x');
      expect(span.traceparent, matches(_traceparent));
      expect(span.traceparent, '00-${span.traceId}-${span.spanId}-01');
    });

    test('ratio 0: nothing is exported, but the trace still propagates as unsampled', () {
      final exported = <SpanRecord>[];
      final tracer = Tracer(sampleRatio: 0, random: Random(1), export: exported.add);
      final span = tracer.startSpan('x')..end();
      expect(exported, isEmpty);
      expect(span.traceparent, endsWith('-00'));
    });

    test('ratio 1: an ended span is exported once, with scrubbed attributes', () {
      final exported = <SpanRecord>[];
      final tracer = Tracer(sampleRatio: 1, random: Random(1), export: exported.add);
      final span = tracer.startSpan('x', attributes: {'user.email': 'ann@example.com', 'n': 3})..end();
      span.end();
      expect(exported, hasLength(1));
      expect(exported.single.attributes['n'], 3);
      expect(exported.single.attributes['user.email'], isNot(contains('ann@example.com')));
    });

    test('a child of an unsampled root is unsampled', () {
      final exported = <SpanRecord>[];
      final tracer = Tracer(sampleRatio: 0, random: Random(1), export: exported.add);
      final root = tracer.startSpan('root');
      tracer.startSpan('child', parent: root).end();
      expect(exported, isEmpty);
    });

    test('the OTLP request carries hex ids, nanosecond strings, kind and error status', () {
      final exported = <SpanRecord>[];
      final tracer = Tracer(sampleRatio: 1, random: Random(1), export: exported.add);
      final root = tracer.startSpan('root');
      tracer.startSpan('GET', parent: root, kind: SpanKind.client).end(error: 'SocketException');
      final json = jsonDecode(jsonEncode(tracesRequest({'service.name': 'a'}, '0.2.0', exported))) as Map<String, dynamic>;
      final span = json['resourceSpans'][0]['scopeSpans'][0]['spans'][0] as Map<String, dynamic>;
      expect(span['traceId'], root.traceId);
      expect(span['parentSpanId'], root.spanId);
      expect(span['kind'], 3);
      expect(span['startTimeUnixNano'], isA<String>());
      expect(span['status'], {'code': 2, 'message': 'SocketException'});
    });
  });

  group('tracing http client', () {
    late List<SpanRecord> exported;
    late Tracer tracer;
    late List<http.BaseRequest> seen;

    TracingClient client(Future<http.Response> Function(http.Request) handler) {
      seen = [];
      return TracingClient(MockClient((r) {
        seen.add(r);
        return handler(r);
      }), () => tracer);
    }

    setUp(() {
      exported = [];
      tracer = Tracer(sampleRatio: 1, random: Random(1), export: exported.add, propagation: PropagationList(['api.example']));
    });

    test('a request to a listed host carries traceparent with the client span; the span records the call', () async {
      final screen = tracer.startSpan('screen home');
      tracer.current = screen;
      final response = await client((_) async => http.Response('ok', 200)).get(Uri.parse('https://api.example/child/1234567?pin=1'));

      expect(response.statusCode, 200);
      final span = exported.single;
      expect(seen.single.headers['traceparent'], '00-${screen.traceId}-${span.spanId}-01');
      expect(span.parentSpanId, screen.spanId);
      expect(span.name, 'HTTP GET');
      expect(span.attributes, containsPair('http.request.method', 'GET'));
      expect(span.attributes, containsPair('server.address', 'api.example'));
      expect(span.attributes, containsPair('url.path', '/child/:id'));
      expect(span.attributes, containsPair('http.response.status_code', 200));
      expect(span.statusCode, 0);
    });

    test('a request to any other host carries no traceparent but is still recorded', () async {
      await client((_) async => http.Response('ok', 200)).get(Uri.parse('https://cdn.other.example/a.png'));
      expect(seen.single.headers.containsKey('traceparent'), isFalse);
      expect(exported.single.attributes['server.address'], 'cdn.other.example');
    });

    test('5xx marks the span as an error; 4xx does not', () async {
      await client((_) async => http.Response('', 503)).get(Uri.parse('https://api.example/a'));
      await client((_) async => http.Response('', 404)).get(Uri.parse('https://api.example/b'));
      expect(exported.map((s) => s.statusCode), [2, 0]);
    });

    test('an exception ends the span as an error and still reaches the caller', () async {
      final c = client((_) async => throw const FormatException('boom'));
      await expectLater(c.get(Uri.parse('https://api.example/a')), throwsA(isA<FormatException>()));
      expect(exported.single.statusCode, 2);
      expect(exported.single.attributes['error.type'], 'FormatException');
    });

    test('without a tracer (monitoring not started) requests pass through untouched', () async {
      final c = TracingClient(MockClient((r) async {
        expect(r.headers.containsKey('traceparent'), isFalse);
        return http.Response('ok', 200);
      }), () => null);
      expect((await c.get(Uri.parse('https://api.example/a'))).statusCode, 200);
    });
  });
}
