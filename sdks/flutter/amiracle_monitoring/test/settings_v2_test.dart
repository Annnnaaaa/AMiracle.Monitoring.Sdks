import 'package:amiracle_monitoring/src/core/settings.dart';
import 'package:flutter_test/flutter_test.dart';

const _key = 'amk_pub_abcdefghijklmnopqrstuvwxyz012345';
const _website = '0b0f1c2e-1111-4222-8333-444455556666';

Map<String, String> _full() => {
      'AMIRACLE_APP': 'demo-app',
      'AMIRACLE_PUBLIC_INGEST_KEY': _key,
      'AMIRACLE_INGEST_ENDPOINT': 'https://ingest.example.com',
      'AMIRACLE_TRACE_PROPAGATION': 'api.demo.example, localhost',
      'AMIRACLE_UMAMI_URL': 'https://stats-ingest.example.com/',
      'AMIRACLE_UMAMI_WEBSITE_ID': _website,
    };

void main() {
  test('traces are exported wherever logs are, at ratio 1, propagating to the listed hosts', () {
    final s = resolveSettings(_full(), const AMiracleMonitoringOptions());

    expect(s.exportTraces, isTrue);
    expect(s.traceSampleRatio, 1.0);
    expect(s.tracePropagation, ['api.demo.example', 'localhost']);
    expect(s.warnings, isEmpty);
  });

  test('traces: false turns span export off but keeps logs', () {
    final s = resolveSettings(_full(), const AMiracleMonitoringOptions(traces: false));
    expect(s.exportTraces, isFalse);
    expect(s.exportLogs, isTrue);
  });

  test('the sample ratio is read, and a bad one is a warning and 1', () {
    expect(resolveSettings({..._full(), 'AMIRACLE_TRACE_SAMPLE_RATIO': '0.25'}, const AMiracleMonitoringOptions()).traceSampleRatio, 0.25);
    final bad = resolveSettings({..._full(), 'AMIRACLE_TRACE_SAMPLE_RATIO': '1.5'}, const AMiracleMonitoringOptions());
    expect(bad.traceSampleRatio, 1.0);
    expect(bad.warnings.single, contains('AMIRACLE_TRACE_SAMPLE_RATIO'));
    expect(resolveSettings(_full(), const AMiracleMonitoringOptions(traceSampleRatio: 0)).traceSampleRatio, 0);
  });

  test('a NaN or infinite ratio from a define is a warning and 1, like any invalid value (review M3)', () {
    for (final raw in ['NaN', 'nan', 'Infinity', '-Infinity']) {
      final s = resolveSettings({..._full(), 'AMIRACLE_TRACE_SAMPLE_RATIO': raw}, const AMiracleMonitoringOptions());
      expect(s.traceSampleRatio, 1.0, reason: raw);
      expect(s.warnings.single, contains('AMIRACLE_TRACE_SAMPLE_RATIO'), reason: raw);
    }
  });

  test('code options for propagation beat the define', () {
    final s = resolveSettings(_full(), const AMiracleMonitoringOptions(tracePropagation: ['api.other.example']));
    expect(s.tracePropagation, ['api.other.example']);
  });

  test('analytics is on with both Umami settings, the URL without its trailing slash', () {
    final s = resolveSettings(_full(), const AMiracleMonitoringOptions(events: ['quiz_done']));
    expect(s.sendAnalytics, isTrue);
    expect(s.umamiUrl, Uri.parse('https://stats-ingest.example.com'));
    expect(s.umamiWebsiteId, _website);
    expect(s.events, ['quiz_done']);
  });

  test('analytics is off without the website id, with analytics: false, or when monitoring is disabled', () {
    expect(resolveSettings({..._full()}..remove('AMIRACLE_UMAMI_WEBSITE_ID'), const AMiracleMonitoringOptions()).sendAnalytics, isFalse);
    expect(resolveSettings(_full(), const AMiracleMonitoringOptions(analytics: false)).sendAnalytics, isFalse);
    expect(resolveSettings(_full(), const AMiracleMonitoringOptions(enabled: false)).sendAnalytics, isFalse);
  });

  test('a website id that is not a UUID, or a public http Umami URL, turns analytics off with a warning', () {
    final badId = resolveSettings({..._full(), 'AMIRACLE_UMAMI_WEBSITE_ID': 'nope'}, const AMiracleMonitoringOptions());
    expect(badId.sendAnalytics, isFalse);
    expect(badId.warnings.single, contains('AMIRACLE_UMAMI_WEBSITE_ID'));

    final http = resolveSettings({..._full(), 'AMIRACLE_UMAMI_URL': 'http://stats.example.com'}, const AMiracleMonitoringOptions());
    expect(http.sendAnalytics, isFalse);
    expect(http.warnings.single, contains('AMIRACLE_UMAMI_URL'));

    final local = resolveSettings({..._full(), 'AMIRACLE_UMAMI_URL': 'http://10.0.2.2:14391'}, const AMiracleMonitoringOptions());
    expect(local.sendAnalytics, isTrue);
  });

  test('nothing new is configured by default', () {
    final s = resolveSettings(compileTimeDefines(), const AMiracleMonitoringOptions());
    expect(s.exportTraces, isFalse);
    expect(s.sendAnalytics, isFalse);
    expect(s.tracePropagation, isEmpty);
  });
}
