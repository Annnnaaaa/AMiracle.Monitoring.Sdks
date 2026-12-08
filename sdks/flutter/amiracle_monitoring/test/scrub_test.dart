import 'dart:math';

import 'package:amiracle_monitoring/src/core/scrub.dart';
import 'package:flutter_test/flutter_test.dart';

// The same cases as sdks/js/test/core/scrub.test.ts, so the three SDKs mask the same things.
void main() {
  group('scrubText', () {
    test('masks a bearer token, all of it', () {
      final token = 'Bearer abc123.def-456_ghi${'a' * 300}';
      expect(scrubText('Authorization: $token'), 'Authorization: ****');
    });

    test('masks a JWT', () {
      const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
      expect(scrubText('token: $jwt'), 'token: ****');
    });

    test('masks an email address', () {
      expect(scrubText('contact carol@example.com'), 'contact ****');
    });

    for (final card in ['4111 1111 1111 1111', '5500-0000-0000-0004', '6011000000000004']) {
      test('masks a card number ($card)', () => expect(scrubText('card $card'), 'card ****'));
    }

    test('masks an Amex card number', () {
      expect(scrubText('amex 3400 000000 00009'), 'amex ****');
    });

    test('masks ingest keys, server and public', () {
      for (final key in ['amk_srv_${'a' * 24}', 'amk_pub_${'B1' * 16}']) {
        expect(scrubText('key $key'), isNot(contains(key)));
      }
    });

    test('masks a query-string assignment but keeps the rest', () {
      expect(scrubText('password=x&page=3'), 'password=****&page=3');
    });

    test('masks a sensitive JSON value', () {
      expect(scrubText('{"accessToken":"x"}'), '{"accessToken":"****"}');
    });

    test('masks a rendered "Name = value" assignment', () {
      expect(scrubText('Password = x'), 'Password = ****');
    });

    test('keeps near misses', () {
      for (final text in ['input_tokens 1234', 'tokenizer bpe', 'order 9999888877776666', 'at 1790934171000000000', 'jane at example dot com']) {
        expect(scrubText(text), text);
      }
    });

    test('scrubs a megabyte of adversarial input quickly', () {
      final watch = Stopwatch()..start();
      for (final input in ['token' * 200000, '?tokenx' * 150000, 'a' * 1000000]) {
        scrubText(input);
      }
      expect(watch.elapsedMilliseconds, lessThan(1000));
    });

    test('the assignment scanner masks exactly what the JS/.NET regex masks', () {
      // The reference: the regex the other SDKs use (too slow in Dart to ship, fine as an oracle).
      final reference = RegExp(
        r'([A-Za-z0-9_.\[\]-]{0,32}(password|passwd|pwd|secret|token|api[_-]?key|apikey|auth|signature|sig)[A-Za-z0-9_.\[\]-]{0,32})(\s*=\s*)([^\s&#,;}]{0,256})',
        caseSensitive: false,
      );
      // Only the assignment rule differs between the two; strip the rest of scrubText out by
      // using pieces that no other pattern can match.
      final pieces = ['pass', 'word', 'Token', 'auth', 'sig', 'api', '_key', 'x', 'yy', '.', '-', '[', ']', '=', ' = ', ' ', '&', '#', ',', ';', '}', '\t', 'Q' * 40];
      final random = Random(42);
      for (var n = 0; n < 5000; n++) {
        final text = List.generate(random.nextInt(14) + 1, (_) => pieces[random.nextInt(pieces.length)]).join();
        final expected = text.replaceAllMapped(reference, (m) => '${m[1]}${m[3]}$mask');
        expect(scrubText(text), expected, reason: 'input: "$text"');
      }
    });

    test('worst case, a full 16 KB of "=" and "@" everywhere, stays fast', () {
      final inputs = ['a=@' * 5461, 'password=x&' * 1489, 'a@b.cc ' * 2340, '${'Q' * 16383}='];
      for (final input in inputs) {
        final watch = Stopwatch()..start();
        scrubText(input);
        expect(watch.elapsedMilliseconds, lessThan(60), reason: input.substring(0, 12));
      }
    });

    test('caps input at 16 KB before scrubbing', () {
      final huge = '${'a' * (20 * 1024)} carol@example.com';
      final result = scrubText(huge);
      expect(result.length, lessThan(maxScrubLength + 20));
      expect(result, endsWith('…[truncated]'));
    });
  });

  group('isSensitiveName', () {
    for (final name in ['UserPassword', 'api_key', 'AccessToken', 'auth.token', 'x-api-key', 'access_token', 'password', 'Cookie']) {
      test('$name is sensitive', () => expect(isSensitiveName(name), isTrue));
    }
    for (final name in ['input_tokens', 'PromptTokenCount', 'author', 'tokenizer', '{OriginalFormat}']) {
      test('$name is not sensitive', () => expect(isSensitiveName(name), isFalse));
    }
  });

  group('scrubAttributes', () {
    test('masks credential-named keys, scrubs strings, keeps numbers and booleans, drops nulls', () {
      final out = scrubAttributes({
        'password': 'hunter2',
        'note': 'mail bob@example.com',
        'attempt': 3,
        'ok': true,
        'missing': null,
        'object': Uri.parse('https://x.example.com/?token=abc'),
      });

      expect(out['password'], mask);
      expect(out['note'], 'mail ****');
      expect(out['attempt'], 3);
      expect(out['ok'], true);
      expect(out.containsKey('missing'), isFalse);
      expect(out['object'], isNot(contains('abc')));
    });
  });
}
