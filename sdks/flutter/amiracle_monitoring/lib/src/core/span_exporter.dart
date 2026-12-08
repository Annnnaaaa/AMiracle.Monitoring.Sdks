// Spans to the ingest gate (plan v2, Task 1), on the shared bounded exporter.
import 'batch_exporter.dart';
import 'trace.dart';

class SpanExporter extends BatchExporter<SpanRecord> {
  SpanExporter({
    required super.endpoint,
    required super.key,
    required super.resource,
    super.client,
    super.scopeVersion,
    super.log,
  }) : super(signal: 'traces');

  @override
  Map<String, Object> encode(Map<String, Object> resource, String scopeVersion, List<SpanRecord> records) =>
      tracesRequest(resource, scopeVersion, records);

  /// Queues an ended span (already scrubbed by [Span.end]).
  void add(SpanRecord span) => enqueue(span);
}
