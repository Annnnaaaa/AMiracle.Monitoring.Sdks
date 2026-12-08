// Log records to the ingest gate (design F2), on the shared bounded exporter.
import 'batch_exporter.dart';
import 'otlp_json.dart';
import 'scrub.dart';

export 'otlp_json.dart' show LogLevel;

class LogExporter extends BatchExporter<LogRecord> {
  LogExporter({
    required super.endpoint,
    required super.key,
    required super.resource,
    super.client,
    super.scopeVersion,
    super.log,
  }) : super(signal: 'logs');

  // Static members are not inherited: kept here for code and tests that name LogExporter.
  static const maxRecords = BatchExporter.maxRecords;
  static const maxBytes = BatchExporter.maxBytes;
  static const batchSize = BatchExporter.batchSize;
  static const tick = BatchExporter.tick;
  static const minBackoff = BatchExporter.minBackoff;
  static const maxBackoff = BatchExporter.maxBackoff;
  static const requestTimeout = BatchExporter.requestTimeout;

  @override
  Map<String, Object> encode(Map<String, Object> resource, String scopeVersion, List<LogRecord> records) =>
      logsRequest(resource, scopeVersion, records);

  void add(LogLevel level, String message, [Map<String, Object?> attributes = const {}, (String, String)? trace]) {
    try {
      if (!accepting) return;
      enqueue(LogRecord(
        DateTime.now().microsecondsSinceEpoch * 1000,
        level,
        scrubText(message),
        scrubAttributes(attributes),
        traceId: trace?.$1,
        spanId: trace?.$2,
      ));
    } catch (_) {
      // Logging must never be the thing that breaks the app.
    }
  }
}
