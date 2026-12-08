/// AMiracle.Monitoring for Flutter apps: crashes and errors to GlitchTip; logs and traces to
/// OpenObserve through the ingest gate; usage analytics to Umami; personal data scrubbed on the device.
library;

export 'src/core/otlp_json.dart' show LogLevel;
export 'src/core/settings.dart' show AMiracleMonitoringOptions;
export 'src/monitoring.dart' show AMiracleMonitoring, MonitoringErrorSink;
