// Port of sdks/js/src/core/scrub.ts (itself a port of the .NET Errors.cs and Pii.cs): the
// same patterns, the same 16 KB cap, the same mask. Logs and errors from a device reach the
// backends with personal data already removed.
//
// Dart's RegExp backtracks like JavaScript's, so the patterns keep the JS port's bounds: the
// quantifiers on both sides of a keyword are limited, and anything unbounded sits at the end
// of a pattern, where it cannot cause exponential backtracking. The megabyte test proves it.

const mask = '****';

/// Text longer than this is cut before scrubbing.
const maxScrubLength = 16 * 1024;

/// Names that are credentials whatever their value (the Collector's key rule).
final _sensitiveName = RegExp(
  r'(password|passwd|passphrase|secret|api[._-]?key|private[._-]?key|credential|connection[._-]?string|authorization|cookie)'
  r'|(^|[._-])(pwd|pass|token)$|[a-z0-9]token$',
  caseSensitive: false,
);

bool isSensitiveName(String name) => name != '{OriginalFormat}' && _sensitiveName.hasMatch(name);

// name=value where the name looks like a credential (query strings, "Password = x"). The JS
// and .NET ports use one regex for this; in Dart that regex costs about 70 ms on 16 KB of
// letters (and 230 ms on "tokentoken..."), because it is tried at every position. The scanner
// below finds the same matches starting from each "=" instead: same keyword list, a name of at
// most 32 characters before and after the keyword, a value of at most 256.
final _assignmentKeyword = RegExp(r'(password|passwd|pwd|secret|token|api[_-]?key|apikey|auth|signature|sig)', caseSensitive: false);
const _maxAroundKeyword = 32;
const _maxKeyword = 10; // "signature", "password" and friends
const _maxValue = 256;

// The same inside JSON: "accessToken":"value".
final _sensitiveJson = RegExp(
  r'("[^"]{0,32}(password|passwd|pwd|secret|token|api[_-]?key|apikey|auth)[^"]{0,32}"\s*:\s*")([^"]{0,256})(")',
  caseSensitive: false,
);

/// Each pattern with a literal it cannot match without (null: always run).
final _patterns = <(String?, RegExp)>[
  (null, RegExp(r'bearer\s+[a-z0-9._~+/=-]+', caseSensitive: false)),
  ('eyJ', RegExp(r'eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*')),
  ('@', RegExp(r'[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}')),
  (null, RegExp(r'\b(?:4\d{3}|5[1-5]\d{2}|2[2-7]\d{2}|6011|65\d{2})(?:[ -]?\d{4}){3}\b')),
  (null, RegExp(r'\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b')),
  ('amk_', RegExp(r'amk_(?:srv|pub)_[A-Za-z0-9]{20,64}')),
];

/// Masks credentials and personal data in free text: assignments, tokens, emails, cards, keys.
String scrubText(String text) {
  if (text.isEmpty) return text;
  var result = text.length > maxScrubLength ? '${text.substring(0, maxScrubLength)}…[truncated]' : text;
  result = _maskAssignments(result);
  if (result.contains(':')) result = result.replaceAllMapped(_sensitiveJson, (m) => '${m[1]}$mask${m[4]}');
  for (final (literal, rx) in _patterns) {
    // A pattern that needs a literal cannot match text without it; skipping it keeps the
    // common case (a short log line with no "@") from paying for the regex at all.
    if (literal == null || result.contains(literal)) result = result.replaceAll(rx, mask);
  }
  return result;
}

String _maskAssignments(String text) {
  var eq = text.indexOf('=');
  if (eq < 0) return text;
  final out = StringBuffer();
  var copied = 0;
  while (eq >= 0) {
    // The name: optional whitespace, then a run of name characters ending just before "=".
    var nameEnd = eq;
    while (nameEnd > copied && _isSpace(text.codeUnitAt(nameEnd - 1))) {
      nameEnd--;
    }
    var nameStart = nameEnd;
    while (nameStart > copied &&
        nameEnd - nameStart < 2 * _maxAroundKeyword + _maxKeyword &&
        _isNameChar(text.codeUnitAt(nameStart - 1))) {
      nameStart--;
    }
    final name = text.substring(nameStart, nameEnd);
    final credential = _assignmentKeyword.allMatches(name).any((m) => name.length - m.end <= _maxAroundKeyword);
    if (!credential) {
      eq = text.indexOf('=', eq + 1);
      continue;
    }

    var valueStart = eq + 1;
    while (valueStart < text.length && _isSpace(text.codeUnitAt(valueStart))) {
      valueStart++;
    }
    var valueEnd = valueStart;
    while (valueEnd < text.length && valueEnd - valueStart < _maxValue && !_endsValue(text.codeUnitAt(valueEnd))) {
      valueEnd++;
    }
    out
      ..write(text.substring(copied, valueStart))
      ..write(mask);
    copied = valueEnd;
    eq = text.indexOf('=', valueEnd > eq ? valueEnd : eq + 1);
  }
  out.write(text.substring(copied));
  return out.toString();
}

bool _isSpace(int c) => c == 0x20 || (c >= 0x09 && c <= 0x0D) || c == 0xA0;

bool _isNameChar(int c) =>
    (c >= 0x30 && c <= 0x39) || // 0-9
    (c >= 0x41 && c <= 0x5A) || // A-Z
    (c >= 0x61 && c <= 0x7A) || // a-z
    c == 0x5F || c == 0x2E || c == 0x5B || c == 0x5D || c == 0x2D; // _ . [ ] -

/// What ends a value in the regex ports ([^\s&#,;}]): whitespace and & # , ; }
bool _endsValue(int c) => _isSpace(c) || c == 0x26 || c == 0x23 || c == 0x2C || c == 0x3B || c == 0x7D;

/// Attribute values as they leave the device: credential-named keys masked whatever their
/// value, strings scrubbed, other primitives kept, anything else turned into scrubbed text.
Map<String, Object> scrubAttributes(Map<String, Object?> attributes) {
  final out = <String, Object>{};
  attributes.forEach((key, value) {
    if (value == null) return;
    if (isSensitiveName(key)) {
      out[key] = mask;
    } else if (value is String) {
      out[key] = scrubText(value);
    } else if (value is num || value is bool) {
      out[key] = value;
    } else {
      out[key] = scrubText(value.toString());
    }
  });
  return out;
}
