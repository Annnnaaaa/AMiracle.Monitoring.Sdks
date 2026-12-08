# Changelog

## 0.2.1

Fixes from an independent review.

- Error reports: `extra`, app-set `contexts` and breadcrumb `data` are scrubbed deeply with the JavaScript SDK's bounds (depth 3, 5 list items, 10 keys, 20 top-level keys, 300 characters, binary never read); breadcrumb `url`/`to`/`from` are anonymized and lose their query (I1).
- Route names are scrubbed once when a screen is entered, so span names, the `screen.name` attribute and the Umami page view carry the same masked value; span names are also scrubbed on export. README: path parameters such as a child's name cannot be caught and must not be used in route names (I2).
- Web builds do not start the log and trace exporters with a native key (the gate refuses the preflight); one warning says so. README platform table corrected (I5).
- `enableAutoSessionTracking = false`: release-health sessions are built natively and bypass the Dart scrubbing (I4, partial; the rest needs a device check).
- `AMIRACLE_TRACE_SAMPLE_RATIO=NaN` is an invalid value (warning, default 1) (M3).
- Sentry failing to start no longer turns logs and traces off, and a failed start leaves no exporter timer running (M4).
- `track()` drops credential-named property keys (M9).

## 0.2.0

Traces, measurements and analytics. `navigatorObserver`: one trace per screen visit, a load span to the first frame, frame counts and memory on the visit, an `app start` span. `tracingClient` records HTTP calls and sends `traceparent` to the hosts in `AMIRACLE_TRACE_PROPAGATION` only; `traceHeaders` for other clients. Log records carry the visit's trace id. `track()` and page views go to Umami. No change needed for v1 code. Passes the mobile contract M1–M6.

## 0.1.0

First version: errors to GlitchTip through `sentry_flutter` 10.1.0, logs to OpenObserve through the ingest gate (OTLP/HTTP JSON, public native key), on-device scrubbing, `init`/`run`/`errorSink`/`log`/`captureError`/`flush`, and `track` as a no-op. Passes the mobile conformance contract (M1–M4).
