// Usage analytics to Umami (plan v2, Task 4, decision V7): the browser SDK's rules. Event names
// from the allow-list when given, primitive properties only, scrubbed, nothing stored on the
// device. Best effort: at most 20 requests wait, a failed one is dropped, nothing is retried.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import 'core/scrub.dart';

class Analytics {
  Analytics({
    required Uri url,
    required this.websiteId,
    required this.app,
    required this.client,
    this.ownsClient = false,
    this.events,
    this.userAgent,
    this.language,
    this.screen,
    void Function(String message)? log,
  })  : _url = url.replace(path: '${url.path}/api/send'),
        _log = log ?? debugPrint;

  static const maxWaiting = 20;

  /// Umami refuses longer event names.
  static const maxNameLength = 50;
  static const requestTimeout = Duration(seconds: 15);

  final Uri _url;
  final String websiteId;
  final String app;
  final http.Client client;

  /// Closed with [close] when the session made it.
  final bool ownsClient;
  final List<String>? events;

  /// Null on the web, where the browser sets its own.
  final String? userAgent;
  final String? language;

  /// Read at each send: the size before the first frame is 0x0, and windows resize.
  final String? Function()? screen;
  final void Function(String) _log;

  final _waiting = <Map<String, Object>>[];
  final _warned = <String>{};
  String _current = '/';
  Future<void>? _sending;
  int _dropped = 0;
  bool _closed = false;

  int get dropped => _dropped;

  /// Completes when nothing is waiting (tests, and flush on pause).
  Future<void> get idle async {
    while (_sending != null) {
      await _sending;
    }
  }

  void pageView(String path) {
    _current = path;
    _queue(null, null);
  }

  void track(String name, [Map<String, Object?> properties = const {}]) {
    try {
      if (name.length > maxNameLength) {
        if (_warned.add(name)) _log("amiracle_monitoring: track('$name') is longer than Umami's $maxNameLength characters; not sent");
        return;
      }
      final allowed = events;
      if (allowed != null && !allowed.contains(name)) {
        if (_warned.add(name)) _log("amiracle_monitoring: track('$name') is not in the events list; not sent");
        return;
      }
      final data = <String, Object>{};
      properties.forEach((k, v) {
        // Credential-named keys are dropped, as on the log and span paths.
        if (isSensitiveName(k)) return;
        switch (v) {
          case final String s:
            data[k] = scrubText(s);
          case final num n when n.isFinite:
            data[k] = n;
          case final bool b:
            data[k] = b;
        }
      });
      _queue(name, data);
    } catch (_) {}
  }

  void _queue(String? name, Map<String, Object>? data) {
    if (_closed) return;
    if (_waiting.length >= maxWaiting) {
      _dropped++;
      return;
    }
    final size = screen?.call();
    _waiting.add({
      'website': websiteId,
      'hostname': app,
      'url': _current,
      'language': ?language,
      if (size != null && size != '0x0') 'screen': size,
      'name': ?name,
      if (data != null && data.isNotEmpty) 'data': data,
    });
    _sending ??= _drain();
  }

  void close() {
    _closed = true;
    _waiting.clear();
    if (ownsClient) client.close();
  }

  /// Cleared in the same step that finds the queue empty: clearing it later (whenComplete runs
  /// in a later microtask) would let an event queued in between wait for the next one.
  Future<void> _drain() async {
    while (true) {
      if (_waiting.isEmpty) {
        _sending = null;
        return;
      }
      final payload = _waiting.removeAt(0);
      try {
        await client
            .post(_url,
                headers: {'Content-Type': 'application/json', 'User-Agent': ?userAgent},
                body: jsonEncode({'type': 'event', 'payload': payload}))
            .timeout(requestTimeout);
      } catch (_) {
        // Offline or refused: analytics is best effort, the event is gone.
      }
    }
  }
}

/// A user agent naming the OS, so Umami counts platforms and does not take the request for a
/// bot. Null on the web, where the browser's own is sent.
String? analyticsUserAgent(TargetPlatform platform, {bool web = kIsWeb}) {
  if (web) return null;
  final os = switch (platform) {
    TargetPlatform.android => 'Linux; Android',
    TargetPlatform.iOS => 'iPhone; CPU iPhone OS like Mac OS X',
    TargetPlatform.macOS => 'Macintosh; Intel Mac OS X',
    TargetPlatform.windows => 'Windows NT 10.0; Win64; x64',
    TargetPlatform.linux => 'X11; Linux x86_64',
    TargetPlatform.fuchsia => 'Fuchsia',
  };
  return 'Mozilla/5.0 ($os) AMiracle/0.2 Flutter';
}
