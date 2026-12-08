import 'package:amiracle_monitoring/src/sentry_scrub.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sentry_flutter/sentry_flutter.dart';

void main() {
  test('message, exception values, tags and extra are scrubbed; credential-named keys removed', () {
    final event = SentryEvent(
      message: SentryMessage('login failed for bob@example.com', template: 'login failed for {email}', params: ['bob@example.com']),
      exceptions: [SentryException(type: 'StateError', value: 'Bearer abcdefghijklmnop expired')],
      tags: {'source': 'zone', 'session_token': 'abc', 'note': 'card 4111 1111 1111 1111'},
      // ignore: deprecated_member_use
      extra: {'apiKey': 'k', 'detail': 'password=hunter2'},
    );

    final out = scrubEvent(event, Hint())!;

    expect(out.message!.formatted, 'login failed for ****');
    expect(out.message!.params, isNull);
    expect(out.exceptions!.single.value, isNot(contains('abcdefghijklmnop')));
    expect(out.tags, {'source': 'zone', 'note': 'card ****'});
    // ignore: deprecated_member_use
    expect(out.extra, {'detail': 'password=****'});
  });

  test('request keeps only safe headers, and loses cookies and body', () {
    final event = SentryEvent(
      request: SentryRequest(
        method: 'GET',
        url: 'https://api.example.com/users?email=bob%40example.com',
        headers: {'User-Agent': 'app/1.0', 'Authorization': 'Bearer secretsecret', 'X-Forwarded-For': '203.0.113.7'},
        cookies: 'session=1',
        data: {'password': 'x'},
      ),
    );

    final request = scrubEvent(event, Hint())!.request!;

    expect(request.headers, {'User-Agent': 'app/1.0'});
    expect(request.url, isNot(contains('bob')));
    expect(request.cookies, isNull);
    expect(request.data, isNull);
  });

  test('the user is never sent', () {
    final event = SentryEvent(user: SentryUser(id: '42', email: 'bob@example.com', ipAddress: '203.0.113.7'));

    expect(scrubEvent(event, Hint())!.user, isNull);
  });

  test('breadcrumbs: message scrubbed, credential-named data dropped, encoded values decoded first', () {
    final crumb = Breadcrumb(
      message: 'GET https://api.example.com/?token=abc',
      data: {'authorization': 'Bearer x', 'url': 'https://api.example.com/p?q=Bearer%20abcdefgh', 'status': 200},
    );

    final out = scrubBreadcrumb(crumb, Hint())!;

    expect(out.message, isNot(contains('abc')));
    expect(out.data!.containsKey('authorization'), isFalse);
    expect(out.data!['url'], isNot(contains('abcdefgh')));
    expect(out.data!['status'], 200);
  });

  test('breadcrumbs inside an event are scrubbed too', () {
    final event = SentryEvent(breadcrumbs: [Breadcrumb(message: 'mail bob@example.com')]);

    expect(scrubEvent(event, Hint())!.breadcrumbs!.single.message, 'mail ****');
  });

  test('a null breadcrumb stays null', () {
    expect(scrubBreadcrumb(null, Hint()), isNull);
  });

  group('nested app data (review I1)', () {
    test('extra: a nested password is dropped and an email one level down is masked', () {
      final event = SentryEvent(
        // ignore: deprecated_member_use
        extra: {
          'request': {'email': 'a@b.example', 'password': 'x', 'items': List.generate(20, (i) => 'v$i')},
          'args': [
            {'password': 'p', 'who': 'bob@example.com'}
          ],
        },
      );

      // ignore: deprecated_member_use
      final extra = scrubEvent(event, Hint())!.extra!;

      expect(extra['request'], {
        'email': '****',
        'items': ['v0', 'v1', 'v2', 'v3', 'v4'],
      });
      expect(extra['args'], [
        {'who': '****'}
      ]);
    });

    test('extra: values beyond the depth become a fixed placeholder', () {
      final event = SentryEvent(
        // ignore: deprecated_member_use
        extra: {
          'a': {'b': {'c': {'d': {'e': 'too deep'}}}},
        },
      );

      // ignore: deprecated_member_use
      expect(scrubEvent(event, Hint())!.extra, {
        'a': {'b': {'c': {'d': '[truncated]'}}},
      });
    });

    test('breadcrumb data: nested password dropped, nested email masked, large list capped', () {
      final crumb = Breadcrumb(data: {
        'args': [
          {'password': 'x', 'mail': 'bob@example.com'}
        ],
        'rows': List.generate(100, (i) => i),
      });

      final out = scrubBreadcrumb(crumb, Hint())!;

      expect(out.data!['args'], [
        {'mail': '****'}
      ]);
      expect(out.data!['rows'], [0, 1, 2, 3, 4]);
    });

    test('breadcrumb url, to and from are anonymized and lose their query', () {
      final crumb = Breadcrumb(data: {
        'url': 'https://api.example.com/users/1234567/photos?token=abc&q=1',
        'from': '/home/0b0f1c2e-1111-4222-8333-444455556666?x=1',
        'to': '/invite/parent@example.com',
      });

      final data = scrubBreadcrumb(crumb, Hint())!.data!;

      expect(data['url'], 'https://api.example.com/users/:id/photos');
      expect(data['from'], '/home/:id');
      expect(data['to'], '/invite/****');
    });

    test('any app-set context value is scrubbed: a custom object, a Set; typed runtimes are kept', () {
      final event = SentryEvent(contexts: Contexts(runtimes: [SentryRuntime(name: 'Dart')]));
      event.contexts['child'] = _Child();
      event.contexts['seen'] = {'Bearer abcdefghijklmnop'};

      final out = scrubEvent(event, Hint())!.contexts;

      expect(out['child'], isA<String>());
      expect(out['child'], isNot(contains('kid@example.com')));
      expect(out['seen'], ['****']);
      expect(out.runtimes.single.name, 'Dart');
    });

    test('app-set contexts are scrubbed; typed contexts are left alone', () {
      final event = SentryEvent(contexts: Contexts(device: SentryDevice(name: 'phone')));
      event.contexts['custom'] = {
        'owner': {'email': 'bob@example.com', 'password': 'x'},
      };
      event.contexts['note'] = 'call bob@example.com';

      final out = scrubEvent(event, Hint())!.contexts;

      expect(out['custom'], {
        'owner': {'email': '****'},
      });
      expect(out['note'], 'call ****');
      expect(out.device?.name, 'phone');
    });
  });
}

class _Child {
  @override
  String toString() => 'Child(contact: kid@example.com)';
}
