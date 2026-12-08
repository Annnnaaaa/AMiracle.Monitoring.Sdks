// A minimal OTLP/JSON encoder for log records (the protobuf JSON mapping: 64-bit integers as
// strings, attribute values tagged by type).

import 'batch_exporter.dart' show OtlpItem;

enum LogLevel { trace, debug, info, warning, error, fatal }

const _severity = {
  LogLevel.trace: (1, 'TRACE'),
  LogLevel.debug: (5, 'DEBUG'),
  LogLevel.info: (9, 'INFO'),
  LogLevel.warning: (13, 'WARN'),
  LogLevel.error: (17, 'ERROR'),
  LogLevel.fatal: (21, 'FATAL'),
};

class LogRecord implements OtlpItem {
  LogRecord(this.timeUnixNano, this.level, this.body, this.attributes, {this.traceId, this.spanId});

  final int timeUnixNano;
  final LogLevel level;
  final String body;
  final Map<String, Object> attributes;

  /// The screen visit the record was written during, so OpenObserve links the log to its trace.
  final String? traceId;
  final String? spanId;

  /// Roughly the size this record adds to a request: an estimate, not a second encoding on
  /// the caller's thread. Text is counted as 1 byte per UTF-16 unit, so mostly non-Latin text
  /// can exceed the 1 MB buffer bound by up to 3x; the record bound still applies.
  @override
  int get approximateBytes {
    var n = 160 + body.length;
    attributes.forEach((k, v) => n += 40 + k.length + (v is String ? v.length : 24));
    return n;
  }

  Map<String, Object> toJson() {
    final (number, text) = _severity[level]!;
    return {
      'timeUnixNano': '$timeUnixNano',
      'observedTimeUnixNano': '$timeUnixNano',
      'severityNumber': number,
      'severityText': text,
      'body': {'stringValue': body},
      'attributes': keyValues(attributes),
      'traceId': ?traceId,
      'spanId': ?spanId,
    };
  }
}

List<Map<String, Object>> keyValues(Map<String, Object> values) => [
      for (final e in values.entries) {'key': e.key, 'value': _anyValue(e.value)},
    ];

Map<String, Object> _anyValue(Object v) => switch (v) {
      bool b => {'boolValue': b},
      int i => {'intValue': '$i'},
      // JSON has no NaN or Infinity: jsonEncode would throw and the record would be lost.
      double d when d.isFinite => {'doubleValue': d},
      _ => {'stringValue': '$v'},
    };

/// One OTLP logs request body for a batch from one resource.
Map<String, Object> logsRequest(Map<String, Object> resource, String scopeVersion, List<LogRecord> records) => {
      'resourceLogs': [
        {
          'resource': {'attributes': keyValues(resource)},
          'scopeLogs': [
            {
              'scope': {'name': 'amiracle_monitoring', 'version': scopeVersion},
              'logRecords': [for (final r in records) r.toJson()],
            },
          ],
        },
      ],
    };
