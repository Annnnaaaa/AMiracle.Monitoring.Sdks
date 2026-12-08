import 'dart:typed_data';

import 'package:amiracle_monitoring/src/core/bounded_scrub.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('strings are scrubbed first, then cut to 300 characters', () {
    expect(scrubBounded('mail bob@example.com now'), 'mail **** now');
    final long = scrubBounded('x' * 1000) as String;
    expect(long, startsWith('x' * 300));
    expect(long.length, lessThan(320));
    expect(long, endsWith('[truncated]'));
  });

  test('credential-named keys are dropped at every level', () {
    final out = scrubBounded({
      'user': {'password': 'hunter2', 'name': 'ok', 'inner': {'apiKey': 'k', 'note': 'fine'}},
    });
    expect(out, {
      'user': {'name': 'ok', 'inner': {'note': 'fine'}},
    });
  });

  test('values below depth 3 become a fixed placeholder', () {
    final out = scrubBounded({
      'a': {'b': {'c': {'d': 'deep'}}},
    });
    expect(out, {
      'a': {'b': {'c': '[truncated]'}},
    });
  });

  test('a list keeps 5 items, an object 10 keys', () {
    expect(scrubBounded(List.generate(50, (i) => i)), [0, 1, 2, 3, 4]);
    final out = scrubBounded({for (var i = 0; i < 40; i++) 'k$i': i}) as Map;
    expect(out.length, 10);
  });

  test('binary data is never iterated', () {
    expect(scrubBounded(Uint8List(5000)), '[binary 5000 bytes]');
    expect(scrubBounded({'b': Uint8List(7)}), {'b': '[binary 7 bytes]'});
  });

  test('numbers, bools and null pass; other objects become scrubbed text', () {
    expect(scrubBounded(3), 3);
    expect(scrubBounded(true), true);
    expect(scrubBounded(null), isNull);
    expect(scrubBounded(double.nan), 'NaN');
    expect(scrubBounded(Exception('failed for bob@example.com')), contains('****'));
  });

  test('a record keeps at most 20 top-level keys and masks nested secrets', () {
    final out = scrubBoundedRecord({
      for (var i = 0; i < 30; i++) 'k$i': i,
      'password': 'x',
    });
    expect(out.length, 20);
    expect(out.containsKey('password'), isFalse);
  });
}
