// Paths and route names anonymized before they are recorded: the JS SDK's rules
// (sdks/js/src/core/anonymize.ts). UUIDs and numbers of 6+ digits become ":id"; the query and
// fragment are dropped, since a native app has no query worth keeping.

final uuidPattern = RegExp(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', caseSensitive: false);
final _longNumber = RegExp(r'^\d{6,}$');

String anonymizePath(String path) {
  var p = path;
  final cut = p.indexOf(RegExp('[?#]'));
  if (cut >= 0) p = p.substring(0, cut);
  return p.split('/').map((s) => uuidPattern.hasMatch(s) || _longNumber.hasMatch(s) ? ':id' : s).join('/');
}
