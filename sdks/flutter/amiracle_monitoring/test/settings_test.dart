import 'package:amiracle_monitoring/src/core/settings.dart';
import 'package:flutter_test/flutter_test.dart';

const _key = 'amk_pub_abcdefghijklmnopqrstuvwxyz012345';
const _dsn = 'https://0123456789abcdef0123456789abcdef@errors-ingest.example.com/3';

Map<String, String> _full() => {
      'AMIRACLE_APP': 'demo-app',
      'AMIRACLE_ENV': 'staging',
      'AMIRACLE_RELEASE': '1.0.0+2',
      'AMIRACLE_PUBLIC_INGEST_KEY': _key,
      'AMIRACLE_INGEST_ENDPOINT': 'https://ingest.example.com',
      'SENTRY_DSN': _dsn,
    };

void main() {
  test('a full configuration turns both features on', () {
    final s = resolveSettings(_full(), const AMiracleMonitoringOptions());

    expect(s.app, 'demo-app');
    expect(s.env, 'staging');
    expect(s.release, '1.0.0+2');
    expect(s.ingestEndpoint, Uri.parse('https://ingest.example.com'));
    expect(s.exportLogs, isTrue);
    expect(s.reportErrors, isTrue);
    expect(s.warnings, isEmpty);
  });

  test('code options beat dart-define values', () {
    final s = resolveSettings(_full(), const AMiracleMonitoringOptions(app: 'other', env: 'production'));

    expect(s.app, 'other');
    expect(s.env, 'production');
  });

  test('environment defaults to production and app to flutter-app with a warning', () {
    final s = resolveSettings({}, const AMiracleMonitoringOptions());

    expect(s.env, 'production');
    expect(s.app, 'flutter-app');
    expect(s.warnings, contains(contains('AMIRACLE_APP')));
  });

  test('without a key there is no log export, and the warning names the setting', () {
    final s = resolveSettings(_full()..remove('AMIRACLE_PUBLIC_INGEST_KEY'), const AMiracleMonitoringOptions());

    expect(s.exportLogs, isFalse);
    expect(s.reportErrors, isTrue);
    expect(s.warnings, contains(contains('AMIRACLE_PUBLIC_INGEST_KEY')));
  });

  test('without an endpoint there is no log export', () {
    final s = resolveSettings(_full()..remove('AMIRACLE_INGEST_ENDPOINT'), const AMiracleMonitoringOptions());

    expect(s.exportLogs, isFalse);
    expect(s.warnings, contains(contains('AMIRACLE_INGEST_ENDPOINT')));
  });

  test('plain http to a public host is refused, so the key never travels in clear text', () {
    final s = resolveSettings(_full()..['AMIRACLE_INGEST_ENDPOINT'] = 'http://ingest.example.com', const AMiracleMonitoringOptions());

    expect(s.exportLogs, isFalse);
    expect(s.warnings, contains(contains('https')));
  });

  test('plain http is allowed to loopback and to the Android emulator host for development', () {
    for (final endpoint in ['http://127.0.0.1:14318', 'http://localhost:4318', 'http://10.0.2.2:14318', 'http://192.168.1.20:4318']) {
      final s = resolveSettings(_full()..['AMIRACLE_INGEST_ENDPOINT'] = endpoint, const AMiracleMonitoringOptions());
      expect(s.exportLogs, isTrue, reason: endpoint);
    }
  });

  test('an endpoint with a query or credentials is refused', () {
    for (final endpoint in ['https://ingest.example.com/?x=1', 'https://u:p@ingest.example.com', 'not a url']) {
      final s = resolveSettings(_full()..['AMIRACLE_INGEST_ENDPOINT'] = endpoint, const AMiracleMonitoringOptions());
      expect(s.exportLogs, isFalse, reason: endpoint);
      expect(s.warnings.join(), isNot(contains('u:p')), reason: 'credentials must not be repeated in a warning');
    }
  });

  test('AMIRACLE_ENABLED=false turns everything off; an unreadable value leaves it on with a warning', () {
    final off = resolveSettings(_full()..['AMIRACLE_ENABLED'] = 'false', const AMiracleMonitoringOptions());
    expect(off.exportLogs, isFalse);
    expect(off.reportErrors, isFalse);

    final odd = resolveSettings(_full()..['AMIRACLE_ENABLED'] = 'maybe', const AMiracleMonitoringOptions());
    expect(odd.exportLogs, isTrue);
    expect(odd.warnings, contains(contains('AMIRACLE_ENABLED')));

    final code = resolveSettings(_full(), const AMiracleMonitoringOptions(enabled: false));
    expect(code.reportErrors, isFalse);
  });

  test('an invalid DSN turns error reporting off; a trailing slash is repaired', () {
    final bad = resolveSettings(_full()..['SENTRY_DSN'] = 'https://errors.example.com/3', const AMiracleMonitoringOptions());
    expect(bad.reportErrors, isFalse);
    expect(bad.warnings, contains(contains('SENTRY_DSN')));

    final slash = resolveSettings(_full()..['SENTRY_DSN'] = '$_dsn/', const AMiracleMonitoringOptions());
    expect(slash.sentryDsn, _dsn);
  });

  test('blank values count as unset', () {
    final s = resolveSettings({'AMIRACLE_APP': '  ', 'SENTRY_DSN': ''}, const AMiracleMonitoringOptions());

    expect(s.app, 'flutter-app');
    expect(s.reportErrors, isFalse);
  });

  test('defines are read from the compile-time environment by default', () {
    // Under `flutter test` without --dart-define every value is empty, so the result is inert.
    final s = resolveSettings(compileTimeDefines(), const AMiracleMonitoringOptions());

    expect(s.exportLogs, isFalse);
    expect(s.reportErrors, isFalse);
  });
}
