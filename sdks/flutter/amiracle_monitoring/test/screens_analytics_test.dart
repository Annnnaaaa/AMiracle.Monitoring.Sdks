import 'dart:convert';
import 'dart:math';
import 'dart:ui';

import 'package:amiracle_monitoring/src/analytics.dart';
import 'package:amiracle_monitoring/src/core/trace.dart';
import 'package:amiracle_monitoring/src/screens.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

FrameTiming _frame({required int buildMs, required int rasterMs}) {
  const us = 1000;
  return FrameTiming(
    vsyncStart: 0,
    buildStart: 0,
    buildFinish: buildMs * us,
    rasterStart: buildMs * us,
    rasterFinish: (buildMs + rasterMs) * us,
    rasterFinishWallTime: (buildMs + rasterMs) * us,
  );
}

void main() {
  group('screen tracker', () {
    late List<SpanRecord> spans;
    late Tracer tracer;
    late List<void Function()> frames;
    late List<String> pageViews;
    late ScreenTracker screens;

    setUp(() {
      spans = [];
      frames = [];
      pageViews = [];
      tracer = Tracer(sampleRatio: 1, random: Random(1), export: spans.add);
      screens = ScreenTracker(tracer: tracer, onScreen: pageViews.add, memory: () => 123456, postFrame: frames.add);
    });

    test('a screen visit is one trace: a root span until the next screen, a load span until its first frame', () {
      screens.enter('/child/1234567');
      final visit = tracer.current!;
      expect(spans, isEmpty);

      for (final f in frames) {
        f();
      }
      final load = spans.single;
      expect(load.name, 'screen load /child/:id');
      expect(load.parentSpanId, visit.spanId);

      screens.enter('/settings');
      final root = spans.firstWhere((s) => s.name == 'screen /child/:id');
      expect(root.parentSpanId, isNull);
      expect(root.traceId, visit.traceId);
      expect(root.attributes['screen.name'], '/child/:id');
      expect(tracer.current!.name, 'screen /settings');
      expect(tracer.current!.traceId, isNot(visit.traceId));
    });

    test('frame counts and memory are attributes of the visit when it ends', () {
      screens.enter('/home');
      screens.onFrames([
        _frame(buildMs: 4, rasterMs: 4),
        _frame(buildMs: 20, rasterMs: 2),
        _frame(buildMs: 2, rasterMs: 30),
        _frame(buildMs: 650, rasterMs: 100),
      ]);
      screens.enter('/next');
      screens.onFrames([_frame(buildMs: 4, rasterMs: 4)]);

      final home = spans.firstWhere((s) => s.name == 'screen /home');
      expect(home.attributes, containsPair('frames.total', 4));
      expect(home.attributes, containsPair('frames.slow', 3));
      expect(home.attributes, containsPair('frames.frozen', 1));
      expect(home.attributes, containsPair('process.memory.rss', 123456));
    });

    test('each screen sends one page view of its anonymized name; an unnamed route is (unnamed)', () {
      screens.enter('/family/0b0f1c2e-1111-4222-8333-444455556666');
      screens.enter(null);
      expect(pageViews, ['/family/:id', '(unnamed)']);
    });

    test('a route carrying an email or a token is masked in the spans and the page view alike (review I2)', () {
      screens.enter('/invite/parent@example.com');
      screens.enter('/cb/Bearer abcdefghijklmnop');
      screens.enter('/verify/eyJhbGciOiJI.eyJzdWIiOiIx.c2ln');
      for (final f in frames) {
        f();
      }
      screens.enter('/done');

      expect(pageViews, ['/invite/****', '/cb/****', '/verify/****', '/done']);
      for (final s in spans) {
        expect(s.name, isNot(contains('parent@example.com')));
        expect(s.name, isNot(contains('abcdefghijklmnop')));
        expect(s.name, isNot(contains('eyJ')));
        expect(s.attributes['screen.name'].toString(), isNot(contains('example.com')));
      }
      final names = spans.map((s) => s.name);
      expect(names, containsAll(['screen /invite/****', 'screen /cb/****']));
      expect(spans.firstWhere((s) => s.name == 'screen /invite/****').attributes['screen.name'], '/invite/****');
    });

    test('pause ends the visit; resume starts a new visit of the same screen without a page view', () {
      screens.enter('/home');
      final first = tracer.current!;
      screens.pause();
      expect(spans.where((s) => s.name == 'screen /home'), hasLength(1));
      expect(tracer.current, isNull);

      screens.resume();
      expect(tracer.current!.name, 'screen /home');
      expect(tracer.current!.traceId, isNot(first.traceId));
      expect(pageViews, ['/home']);

      // Coming back from the background is not a screen load: only the push had one.
      for (final f in frames) {
        f();
      }
      expect(spans.where((s) => s.name == 'screen load /home'), hasLength(1));
    });

    test('without a tracer only page views are produced', () {
      final views = <String>[];
      final noTraces = ScreenTracker(tracer: null, onScreen: views.add, postFrame: (_) {});
      noTraces
        ..enter('/a')
        ..onFrames([_frame(buildMs: 30, rasterMs: 1)])
        ..pause()
        ..resume();
      expect(views, ['/a']);
    });
  });

  group('analytics', () {
    late List<http.Request> sent;
    late List<String> console;

    Analytics analytics({List<String>? events, int status = 200}) {
      sent = [];
      console = [];
      return Analytics(
        url: Uri.parse('https://stats-ingest.example.com'),
        websiteId: '0b0f1c2e-1111-4222-8333-444455556666',
        app: 'demo-app',
        events: events,
        client: MockClient((r) async {
          sent.add(r);
          return http.Response('{}', status);
        }),
        userAgent: 'Mozilla/5.0 (Linux; Android) AMiracle/0.2',
        language: 'hy-AM',
        screen: () => '1080x2400',
        log: console.add,
      );
    }

    Map<String, dynamic> payload(http.Request r) => (jsonDecode(r.body) as Map<String, dynamic>)['payload'] as Map<String, dynamic>;

    test('a page view is a Umami event without a name, for the website, with the app as hostname', () async {
      final a = analytics();
      a.pageView('/child/:id');
      await a.idle;

      final r = sent.single;
      expect(r.url, Uri.parse('https://stats-ingest.example.com/api/send'));
      expect(r.headers['user-agent'], 'Mozilla/5.0 (Linux; Android) AMiracle/0.2');
      expect(jsonDecode(r.body)['type'], 'event');
      expect(payload(r), {
        'website': '0b0f1c2e-1111-4222-8333-444455556666',
        'hostname': 'demo-app',
        'url': '/child/:id',
        'language': 'hy-AM',
        'screen': '1080x2400',
      });
    });

    test('track sends the event name on the current screen, with primitive properties only, scrubbed', () async {
      final a = analytics();
      a.pageView('/quiz');
      a.track('quiz_done', {'score': 7, 'perfect': false, 'ratio': 0.5, 'note': 'mail ann@example.com', 'list': [1, 2], 'nested': {'a': 1}});
      await a.idle;

      final p = payload(sent.last);
      expect(p['name'], 'quiz_done');
      expect(p['url'], '/quiz');
      final data = p['data'] as Map<String, dynamic>;
      expect(data.keys, unorderedEquals(['score', 'perfect', 'ratio', 'note']));
      expect(data['note'], isNot(contains('ann@example.com')));
    });

    test('credential-named property keys are dropped, whatever the value (review M9)', () async {
      final a = analytics();
      a.track('login', {'password': 'hunter2', 'apiKey': 'k', 'auth_token': 'abc', 'step': 2});
      await a.idle;

      final data = payload(sent.last)['data'] as Map<String, dynamic>;
      expect(data, {'step': 2});
      expect(jsonEncode(sent.last.body), isNot(contains('hunter2')));
    });

    test('with an allow-list, an unknown event is dropped with one warning per name', () async {
      final a = analytics(events: ['quiz_done']);
      a
        ..track('quiz_done')
        ..track('typo_event')
        ..track('typo_event');
      await a.idle;
      expect(sent.map((r) => payload(r)['name']), ['quiz_done']);
      expect(console.where((m) => m.contains('typo_event')), hasLength(1));
    });

    test('at most 20 requests wait; the rest are dropped', () async {
      final a = analytics();
      for (var i = 0; i < 50; i++) {
        a.track('e$i');
      }
      await a.idle;
      expect(sent.length, lessThanOrEqualTo(21));
      expect(a.dropped, greaterThanOrEqualTo(29));
    });

    test('an event name longer than Umami accepts (50) is dropped with a warning', () async {
      final a = analytics();
      a
        ..track('x' * 51)
        ..track('y' * 50);
      await a.idle;
      expect(sent.map((r) => payload(r)['name']), ['y' * 50]);
      expect(console.single, contains('50'));
    });

    test('the screen size is read at each send, and an unknown (0x0) size is left out', () async {
      var size = '0x0';
      sent = [];
      final a = Analytics(
        url: Uri.parse('https://stats-ingest.example.com'),
        websiteId: '0b0f1c2e-1111-4222-8333-444455556666',
        app: 'demo-app',
        client: MockClient((r) async {
          sent.add(r);
          return http.Response('{}', 200);
        }),
        screen: () => size,
      );
      a.track('before');
      await a.idle;
      size = '1080x2400';
      a.track('after');
      await a.idle;
      expect(payload(sent.first).containsKey('screen'), isFalse);
      expect(payload(sent.last)['screen'], '1080x2400');
    });

    test('a failed send is dropped, never retried and never thrown', () async {
      final a = analytics(status: 500);
      a.track('x');
      await a.idle;
      a.track('y');
      await a.idle;
      expect(sent, hasLength(2));
    });
  });
}
