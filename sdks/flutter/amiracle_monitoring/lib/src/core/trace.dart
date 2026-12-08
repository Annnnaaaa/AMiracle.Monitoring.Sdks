// A minimal tracer (plan v2, Task 2): spans with W3C trace context, head sampling, OTLP/JSON
// encoding, and a package:http client that records calls and sends `traceparent` only to the
// hosts on the propagation list. No OpenTelemetry dependency: the JS edge tracer's approach.
import 'dart:math';

import 'package:http/http.dart' as http;

import 'anonymize.dart';
import 'batch_exporter.dart' show OtlpItem;
import 'otlp_json.dart' show keyValues;
import 'scrub.dart';

/// OTLP wire values.
abstract final class SpanKind {
  static const internal = 1;
  static const client = 3;
}

/// Hosts that may receive `traceparent`: exact host, any port, http or https (the JS rule,
/// sdks/js/src/browser/traces.ts). Never a suffix match: `api.example` does not cover
/// `evil-api.example`.
class PropagationList {
  PropagationList(Iterable<String> hosts) : _hosts = {for (final h in hosts) h.trim().toLowerCase()}..remove('');

  final Set<String> _hosts;

  bool allows(Uri uri) => (uri.scheme == 'https' || uri.scheme == 'http') && _hosts.contains(uri.host.toLowerCase());
}

/// An ended span, ready to export.
class SpanRecord implements OtlpItem {
  SpanRecord({
    required this.traceId,
    required this.spanId,
    required this.parentSpanId,
    required this.name,
    required this.kind,
    required this.startTimeUnixNano,
    required this.endTimeUnixNano,
    required this.attributes,
    required this.statusCode,
    required this.statusMessage,
  });

  final String traceId;
  final String spanId;
  final String? parentSpanId;
  final String name;
  final int kind;
  final int startTimeUnixNano;
  final int endTimeUnixNano;
  final Map<String, Object> attributes;

  /// 0 unset, 2 error.
  final int statusCode;
  final String? statusMessage;

  @override
  int get approximateBytes {
    var n = 260 + name.length + (statusMessage?.length ?? 0);
    attributes.forEach((k, v) => n += 40 + k.length + (v is String ? v.length : 24));
    return n;
  }

  Map<String, Object> toJson() => {
        'traceId': traceId,
        'spanId': spanId,
        'parentSpanId': ?parentSpanId,
        'name': name,
        'kind': kind,
        'startTimeUnixNano': '$startTimeUnixNano',
        'endTimeUnixNano': '$endTimeUnixNano',
        'attributes': keyValues(attributes),
        'status': {'code': statusCode, 'message': ?statusMessage},
      };
}

/// One OTLP traces request body for a batch from one resource.
Map<String, Object> tracesRequest(Map<String, Object> resource, String scopeVersion, List<SpanRecord> spans) => {
      'resourceSpans': [
        {
          'resource': {'attributes': keyValues(resource)},
          'scopeSpans': [
            {
              'scope': {'name': 'amiracle_monitoring', 'version': scopeVersion},
              'spans': [for (final s in spans) s.toJson()],
            },
          ],
        },
      ],
    };

class Span {
  Span._(this._tracer, this.traceId, this.spanId, this.parentSpanId, this.name, this.kind, this.sampled, this.startTimeUnixNano,
      Map<String, Object?> attributes)
      : _attributes = {...attributes};

  final Tracer _tracer;
  final String traceId;
  final String spanId;
  final String? parentSpanId;
  final String name;
  final int kind;
  final bool sampled;
  final int startTimeUnixNano;
  final Map<String, Object?> _attributes;
  bool _ended = false;

  bool get ended => _ended;

  /// The W3C header value for a request made inside this span.
  String get traceparent => '00-$traceId-$spanId-${sampled ? '01' : '00'}';

  void setAttribute(String key, Object? value) {
    if (!_ended) _attributes[key] = value;
  }

  /// Ends the span once; a second call does nothing. [error] marks it failed.
  void end({String? error}) {
    if (_ended) return;
    _ended = true;
    if (!sampled) return;
    _tracer._export?.call(SpanRecord(
      traceId: traceId,
      spanId: spanId,
      parentSpanId: parentSpanId,
      name: scrubText(name), // backstop: a name is free text like an attribute
      kind: kind,
      startTimeUnixNano: startTimeUnixNano,
      endTimeUnixNano: _tracer._now(),
      attributes: scrubAttributes(_attributes),
      statusCode: error == null ? 0 : 2,
      statusMessage: error == null ? null : scrubText(error),
    ));
  }
}

class Tracer {
  Tracer({
    required this.sampleRatio,
    Random? random,
    void Function(SpanRecord span)? export,
    PropagationList? propagation,
    int Function()? clock,
  })  : _random = random ?? Random.secure(),
        // Named parameters cannot be private, so these cannot be initializing formals.
        // ignore: prefer_initializing_formals
        _export = export,
        propagation = propagation ?? PropagationList(const []),
        _now = clock ?? (() => DateTime.now().microsecondsSinceEpoch * 1000);

  /// Probability that a new trace is recorded, 0..1.
  final double sampleRatio;
  final PropagationList propagation;
  final Random _random;
  final void Function(SpanRecord)? _export;
  final int Function() _now;

  /// The span that HTTP calls and other work attach to: the current screen visit.
  Span? current;

  Span startSpan(String name, {Span? parent, int kind = SpanKind.internal, Map<String, Object?> attributes = const {}}) {
    final traceId = parent?.traceId ?? _hex(16);
    final sampled = parent?.sampled ?? (sampleRatio >= 1 || (sampleRatio > 0 && _random.nextDouble() < sampleRatio));
    return Span._(this, traceId, _hex(8), parent?.spanId, name, kind, sampled, _now(), attributes);
  }

  /// `traceparent` for a request to [uri] made by a client the package does not wrap (dio):
  /// the current span's context when [uri] is on the propagation list, otherwise nothing.
  Map<String, String> headersFor(Uri uri) {
    final span = current;
    return span != null && propagation.allows(uri) ? {'traceparent': span.traceparent} : const {};
  }

  /// Random lowercase hex of [bytes] bytes, never all zeros (an invalid W3C id).
  String _hex(int bytes) {
    while (true) {
      final b = List<int>.generate(bytes, (_) => _random.nextInt(256));
      if (b.any((x) => x != 0)) return b.map((x) => x.toRadixString(16).padLeft(2, '0')).join();
    }
  }
}

/// A package:http client that records each call as a client span under the current screen
/// visit, and adds `traceparent` for hosts on the propagation list. Without a tracer
/// (monitoring off or not started), requests pass through untouched.
class TracingClient extends http.BaseClient {
  TracingClient(this._inner, this._tracer);

  final http.Client _inner;
  final Tracer? Function() _tracer;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    final Tracer? tracer;
    try {
      tracer = _tracer();
    } catch (_) {
      // Tracing must never stop the request.
      return _inner.send(request);
    }
    // Outside the try: a failed send must reach the caller, never be caught and sent again.
    if (tracer == null) return _inner.send(request);
    final Span span;
    try {
      final url = request.url;
      span = tracer.startSpan('HTTP ${request.method}', parent: tracer.current, kind: SpanKind.client, attributes: {
        'http.request.method': request.method,
        'server.address': url.host,
        if (url.hasPort) 'server.port': url.port,
        'url.scheme': url.scheme,
        'url.path': anonymizePath(url.path),
      });
      if (tracer.propagation.allows(url)) request.headers['traceparent'] = span.traceparent;
    } catch (_) {
      // Tracing must never stop the request.
      return _inner.send(request);
    }
    try {
      final response = await _inner.send(request);
      span
        ..setAttribute('http.response.status_code', response.statusCode)
        ..end(error: response.statusCode >= 500 ? 'HTTP ${response.statusCode}' : null);
      return response;
    } catch (e) {
      span
        ..setAttribute('error.type', e.runtimeType.toString())
        ..end(error: e.runtimeType.toString());
      rethrow;
    }
  }

  @override
  void close() => _inner.close();
}
