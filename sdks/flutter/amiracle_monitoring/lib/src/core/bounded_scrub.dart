// Port of sdks/js/src/core/bounded-scrub.ts: one bounded deep scrubber for app-set data that
// reaches an error report (event `extra`, `contexts`, breadcrumb `data`). The cost is paid
// inside the app's own call, so depth, list items, object keys and string length are capped
// and binary data is never iterated. Masking comes before truncation.
import 'dart:typed_data';

import 'scrub.dart';

const maxFieldLength = 300;
const maxArrayItems = 5;
const maxObjectKeys = 10;
const maxDepth = 3;

/// Top-level keys kept in an event's `extra` / a breadcrumb's `data`.
const maxTopLevelKeys = 20;

/// What stands in for a value nested deeper than [maxDepth].
const truncatedPlaceholder = '[truncated]';

String capLength(String text, [int max = maxFieldLength]) =>
    text.length > max ? '${text.substring(0, max)}…[truncated]' : text;

/// Scrubs and bounds one value. Credential-named map keys are dropped at every level, strings
/// go through [scrubText] and a hard cap, lists and maps are cut to a few items/keys and a few
/// levels, and byte buffers become `[binary N bytes]` without being read.
Object? scrubBounded(Object? value, [int depth = 0]) {
  switch (value) {
    case null:
    case bool():
      return value;
    case final num n:
      return n.isFinite ? n : n.toString();
    case final String s:
      return capLength(scrubText(s));
    case final TypedData d:
      return '[binary ${d.lengthInBytes} bytes]';
    case final Map<dynamic, dynamic> m:
      if (depth >= maxDepth) return truncatedPlaceholder;
      return _copyKeys(m, depth, maxObjectKeys);
    case final Iterable<dynamic> l:
      if (depth >= maxDepth) return truncatedPlaceholder;
      return [for (final item in l.take(maxArrayItems)) scrubBounded(item, depth + 1)];
    default:
      return capLength(scrubText(value.toString()));
  }
}

Map<String, Object?> _copyKeys(Map<dynamic, dynamic> source, int depth, int max) {
  final out = <String, Object?>{};
  for (final e in source.entries) {
    final key = e.key.toString();
    if (isSensitiveName(key)) continue;
    if (out.length >= max) break;
    out[key] = scrubBounded(e.value, depth + 1);
  }
  return out;
}

/// Scrubs and bounds an object of top-level entries: at most [maxTopLevelKeys] keys, each
/// value through [scrubBounded]. [valueFor] replaces the default for one value.
Map<String, Object?> scrubBoundedRecord(
  Map<String, Object?> record, {
  Object? Function(String key, Object? value)? valueFor,
}) {
  final out = <String, Object?>{};
  for (final e in record.entries) {
    if (isSensitiveName(e.key)) continue;
    if (out.length >= maxTopLevelKeys) break;
    out[e.key] = valueFor != null ? valueFor(e.key, e.value) : scrubBounded(e.value);
  }
  return out;
}
