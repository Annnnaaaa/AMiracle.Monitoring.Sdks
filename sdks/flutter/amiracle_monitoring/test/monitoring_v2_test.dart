import 'dart:convert';

import 'package:amiracle_monitoring/amiracle_monitoring.dart';
import 'package:amiracle_monitoring/src/core/settings.dart';
import 'package:amiracle_monitoring/src/error_backend.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

class _NoErrors implements ErrorBackend {
  @override
  Future<void> start(ResolvedSettings settings) async {}

  @override
  Future<String?> capture(Object error, StackTrace stack, String source) async => null;
}

const _website = '0b0f1c2e-1111-4222-8333-444455556666';
const _configured = {
  'AMIRACLE_APP': 'demo-app',
  'AMIRACLE_ENV': 'production',
  'AMIRACLE_PUBLIC_INGEST_KEY': 'amk_pub_abcdefghijklmnopqrstuvwxyz012345',
  'AMIRACLE_INGEST_ENDPOINT': 'https://ingest.example.com',
  'AMIRACLE_TRACE_PROPAGATION': 'api.demo.example',
  'AMIRACLE_UMAMI_URL': 'https://stats-ingest.example.com',
  'AMIRACLE_UMAMI_WEBSITE_ID': _website,
};

void main() {
  late List<http.Request> sent;
  late List<http.Request> api;

  setUp(() {
    sent = [];
    api = [];
    AMiracleMonitoring.resetForTest();
    AMiracleMonitoring.errorBackendFactory = _NoErrors.new;
    AMiracleMonitoring.httpClient = MockClient((r) async {
      sent.add(r);
      return http.Response('{}', 200);
    });
    AMiracleMonitoring.defines = () => _configured;
    AMiracleMonitoring.console = (_) {};
  });

  tearDown(AMiracleMonitoring.resetForTest);

  final apiClient = MockClient((r) async {
    api.add(r);
    return http.Response('[]', 200);
  });

  List<Map<String, dynamic>> spans() => [
        for (final r in sent.where((r) => r.url.path == '/v1/traces'))
          for (final s in ((jsonDecode(r.body) as Map)['resourceSpans'] as List).single['scopeSpans'].single['spans'] as List)
            s as Map<String, dynamic>,
      ];

  List<Map<String, dynamic>> logs() => [
        for (final r in sent.where((r) => r.url.path == '/v1/logs'))
          for (final l in ((jsonDecode(r.body) as Map)['resourceLogs'] as List).single['scopeLogs'].single['logRecords'] as List)
            l as Map<String, dynamic>,
      ];

  List<Map<String, dynamic>> umami() => [
        for (final r in sent.where((r) => r.url.path == '/api/send')) (jsonDecode(r.body) as Map)['payload'] as Map<String, dynamic>,
      ];

  Widget app() => MaterialApp(
        navigatorObservers: [AMiracleMonitoring.navigatorObserver],
        initialRoute: '/home',
        routes: {
          '/home': (_) => const Text('home'),
          '/child': (_) => const Text('child'),
        },
      );

  testWidgets('a screen visit, the API call made on it, a log and a page view all reach their backends, linked', (tester) async {
    await tester.runAsync(() => AMiracleMonitoring.init());
    await tester.pumpWidget(app());
    await tester.pump();

    await tester.runAsync(() async {
      await AMiracleMonitoring.tracingClient(apiClient).get(Uri.parse('https://api.demo.example/users/1234567'));
      AMiracleMonitoring.log(LogLevel.info, 'opened');
      AMiracleMonitoring.track('quiz_done', {'score': 7});
      await AMiracleMonitoring.flush();
    });

    final all = spans();
    final load = all.firstWhere((s) => s['name'] == 'screen load /home');
    final call = all.firstWhere((s) => s['name'] == 'HTTP GET');
    expect(call['traceId'], load['traceId']);
    expect(call['parentSpanId'], load['parentSpanId']);
    expect(api.single.headers['traceparent'], '00-${call['traceId']}-${call['spanId']}-01');
    expect(logs().single['traceId'], call['traceId']);
    expect(umami().map((p) => (p['url'], p['name'])), [('/home', null), ('/home', 'quiz_done')]);
    expect(sent.firstWhere((r) => r.url.path == '/v1/traces').headers['authorization'], startsWith('Bearer amk_pub_'));

    AMiracleMonitoring.resetForTest();
  });

  testWidgets('navigating ends the visit with its measurements and starts the next one', (tester) async {
    await tester.runAsync(() => AMiracleMonitoring.init());
    await tester.pumpWidget(app());
    await tester.pump();
    tester.state<NavigatorState>(find.byType(Navigator)).pushNamed('/child');
    await tester.pumpAndSettle();
    await tester.runAsync(AMiracleMonitoring.flush);

    final home = spans().firstWhere((s) => s['name'] == 'screen /home');
    final keys = [for (final a in home['attributes'] as List) a['key']];
    expect(keys, containsAll(['screen.name', 'frames.total', 'frames.slow', 'frames.frozen']));
    expect(umami().map((p) => p['url']), ['/home', '/child']);

    AMiracleMonitoring.resetForTest();
  });

  testWidgets('replacing or removing the top page starts a visit of the page now on top', (tester) async {
    await tester.runAsync(() => AMiracleMonitoring.init());
    await tester.pumpWidget(app());
    await tester.pump();
    final nav = tester.state<NavigatorState>(find.byType(Navigator));
    nav.pushNamed('/child');
    await tester.pumpAndSettle();

    final top = ModalRoute.of(tester.element(find.text('child')))!;
    nav.replace(oldRoute: top, newRoute: MaterialPageRoute<void>(settings: const RouteSettings(name: '/replaced'), builder: (_) => const Text('replaced')));
    await tester.pumpAndSettle();
    nav.removeRoute(ModalRoute.of(tester.element(find.text('replaced')))!);
    await tester.pumpAndSettle();
    await tester.runAsync(AMiracleMonitoring.flush);

    expect(umami().map((p) => p['url']), ['/home', '/child', '/replaced', '/home']);

    AMiracleMonitoring.resetForTest();
  });

  testWidgets('traces: false exports no spans but still propagates traceparent to the API', (tester) async {
    await tester.runAsync(() => AMiracleMonitoring.init(options: const AMiracleMonitoringOptions(traces: false)));
    await tester.pumpWidget(app());
    await tester.runAsync(() async {
      await AMiracleMonitoring.tracingClient(apiClient).get(Uri.parse('https://api.demo.example/x'));
      await AMiracleMonitoring.flush();
    });

    expect(spans(), isEmpty);
    expect(api.single.headers['traceparent'], isNotNull);
    expect(AMiracleMonitoring.traceHeaders(Uri.parse('https://api.demo.example/y')), contains('traceparent'));
    expect(AMiracleMonitoring.traceHeaders(Uri.parse('https://elsewhere.example/y')), isEmpty);

    AMiracleMonitoring.resetForTest();
  });

  testWidgets('without configuration everything is inert and the app works', (tester) async {
    AMiracleMonitoring.defines = () => const {};
    await tester.runAsync(() => AMiracleMonitoring.init());
    await tester.pumpWidget(app());
    await tester.runAsync(() async {
      final r = await AMiracleMonitoring.tracingClient(apiClient).get(Uri.parse('https://api.demo.example/x'));
      expect(r.statusCode, 200);
      AMiracleMonitoring.track('quiz_done');
      await AMiracleMonitoring.flush();
    });

    expect(sent, isEmpty);
    expect(api.single.headers.containsKey('traceparent'), isFalse);
    expect(find.text('home'), findsOneWidget);

    AMiracleMonitoring.resetForTest();
  });

  testWidgets('pausing the app ends the visit and sends what is queued', (tester) async {
    await tester.runAsync(() => AMiracleMonitoring.init());
    await tester.pumpWidget(app());
    await tester.pump();
    await tester.runAsync(() async {
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });

    expect(spans().map((s) => s['name']), contains('screen /home'));

    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    AMiracleMonitoring.resetForTest();
  });
}
