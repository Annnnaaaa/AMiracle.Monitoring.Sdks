// Sends records to the ingest gate as OTLP/HTTP JSON, one signal per exporter (design F2).
// Bounded: at most 1,000 records or 1 MB wait to be sent, and when full, new records are
// dropped (spec A7). Shared by logs and spans. Nothing here ever throws into the app.
import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

/// A record an exporter can queue: its size estimate is what the 1 MB bound counts.
abstract interface class OtlpItem {
  int get approximateBytes;
}

abstract class BatchExporter<R extends OtlpItem> {
  BatchExporter({
    required Uri endpoint,
    required String signal,
    required String key,
    required Map<String, Object> resource,
    http.Client? client,
    this.scopeVersion = '0.2.1',
    void Function(String message)? log,
  })  : _url = endpoint.replace(path: '${endpoint.path.replaceAll(RegExp(r'/+$'), '')}/v1/$signal'),
        _signal = signal,
        // Named parameters cannot be private, so these cannot be initializing formals.
        // ignore: prefer_initializing_formals
        _key = key,
        // ignore: prefer_initializing_formals
        _resource = resource,
        _client = client ?? http.Client(),
        _ownsClient = client == null,
        _log = log ?? debugPrint {
    _ticker = Timer.periodic(tick, (_) => _sendNext());
  }

  static const maxRecords = 1000;
  static const maxBytes = 1024 * 1024;
  static const batchSize = 100;
  static const tick = Duration(seconds: 5);
  static const minBackoff = Duration(seconds: 5);
  static const maxBackoff = Duration(minutes: 5);
  static const requestTimeout = Duration(seconds: 15);

  final Uri _url;
  final String _signal;
  final String _key;
  final Map<String, Object> _resource;
  final http.Client _client;
  final bool _ownsClient;
  final void Function(String) _log;
  final String scopeVersion;

  final _queue = <(R, int)>[];
  int _queuedBytes = 0;
  int _dropped = 0;
  late final Timer _ticker;
  Timer? _backoffTimer;
  Duration _backoff = Duration.zero;
  Future<void>? _inFlight;
  bool _stopped = false;
  bool _closed = false;

  /// One OTLP request body for a batch.
  @protected
  Map<String, Object> encode(Map<String, Object> resource, String scopeVersion, List<R> records);

  /// Records dropped because the buffer was full or the batch could never be accepted.
  int get dropped => _dropped;

  /// Records waiting to be sent.
  int get pending => _queue.length;

  /// Export stopped for the session (the gate refused the key).
  bool get stopped => _stopped;

  /// False once closed or stopped: callers can skip building a record nobody will send.
  bool get accepting => !_closed && !_stopped;

  /// Queues an already scrubbed record. Never throws.
  @protected
  void enqueue(R record) {
    try {
      if (!accepting) return;
      final size = record.approximateBytes;
      if (_queue.length >= maxRecords || _queuedBytes + size > maxBytes) {
        _dropped++;
        return;
      }
      _queue.add((record, size));
      _queuedBytes += size;
      if (_queue.length >= batchSize) unawaited(_sendNext());
    } catch (_) {
      // Telemetry must never be the thing that breaks the app.
    }
  }

  /// Sends everything queued now, unless the gate asked to wait (429/5xx back-off).
  Future<void> flush() async {
    while (!_stopped && !_closed && _backoffTimer == null) {
      // A batch already on its way (the tick, or a full batch) is waited for, not skipped:
      // a flush on app pause must not return while records are still unsent.
      final inFlight = _inFlight;
      if (inFlight != null) {
        await inFlight;
        continue;
      }
      if (_queue.isEmpty) return;
      final before = _queue.length;
      await _sendNext();
      if (_queue.length >= before) return; // nothing went out (the gate refused): do not spin
    }
  }

  void close() {
    if (_closed) return;
    _closed = true;
    _ticker.cancel();
    _backoffTimer?.cancel();
    if (_ownsClient) _client.close();
  }

  Future<void> _sendNext() {
    if (_inFlight != null || _stopped || _closed || _backoffTimer != null || _queue.isEmpty) return Future.value();
    final send = _inFlight = _send();
    return send.whenComplete(() => _inFlight = null);
  }

  Future<void> _send() async {
    final batch = _queue.take(batchSize).toList();
    try {
      final body = jsonEncode(encode(_resource, scopeVersion, [for (final (r, _) in batch) r]));
      final response = await _client
          .post(_url, headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer $_key'}, body: body)
          .timeout(requestTimeout);
      final status = response.statusCode;
      if (status >= 200 && status < 300) {
        _remove(batch.length);
        _backoff = Duration.zero;
      } else if (status == 401 || status == 403) {
        _stopped = true;
        _dropped += _queue.length;
        _queue.clear();
        _queuedBytes = 0;
        _log('amiracle_monitoring: the ingest gate refused the key ($status); ${_label()} export is off for this session');
      } else if (status == 429 || status >= 500) {
        _scheduleRetry(_retryAfter(response.headers['retry-after']));
      } else {
        // 400, 413 and the like: this batch can never be accepted. Drop it and carry on.
        _remove(batch.length);
        _dropped += batch.length;
      }
    } catch (_) {
      // Offline, DNS, timeout: keep the batch (within the bound) and try again later.
      _scheduleRetry(null);
    }
    if (_queue.length >= batchSize && _backoffTimer == null && !_stopped && !_closed) {
      // After this send's future completes, so the chained send is not seen as "in flight".
      scheduleMicrotask(() => unawaited(_sendNext()));
    }
  }

  String _label() => switch (_signal) { 'logs' => 'log', 'traces' => 'trace', _ => _signal };

  void _remove(int count) {
    for (final (_, size) in _queue.take(count)) {
      _queuedBytes -= size;
    }
    _queue.removeRange(0, count);
  }

  void _scheduleRetry(Duration? serverAsked) {
    _backoff = _backoff == Duration.zero ? minBackoff : Duration(milliseconds: min(_backoff.inMilliseconds * 2, maxBackoff.inMilliseconds));
    final wait = serverAsked ?? _backoff;
    _backoffTimer = Timer(wait, () {
      _backoffTimer = null;
      unawaited(_sendNext());
    });
  }

  /// Retry-After in seconds (the HTTP-date form is not used by the gate), kept between the
  /// minimum back-off and the cap: "Retry-After: 0" must not turn every device into a tight loop.
  static Duration? _retryAfter(String? header) {
    final seconds = int.tryParse(header?.trim() ?? '');
    if (seconds == null || seconds < 0) return null;
    return Duration(seconds: seconds.clamp(minBackoff.inSeconds, maxBackoff.inSeconds));
  }
}
