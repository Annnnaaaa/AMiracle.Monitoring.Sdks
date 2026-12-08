# amiracle_monitoring

AMiracle.Monitoring for Flutter apps (Android, iOS, desktop; **web: errors and analytics only**, see below):

- **Crashes and errors** go to GlitchTip through the official `sentry_flutter` SDK: native crashes, offline caching on the device, release and environment.
- **Logs** go to OpenObserve through the ingest gate, as OTLP/HTTP JSON, with the app's **public native key** (Android, iOS, desktop; not on the web).
- **Traces** (0.2.0; Android, iOS, desktop): one trace per screen visit, the HTTP calls made on it, and `traceparent` to the app's own API, so a slow request on the phone and the server work behind it are one trace. Frame counts, memory and app start ride on the spans.
- **Usage analytics** (0.2.0): screen page views and `track()` events to Umami, cookieless, nothing stored on the device.
- **Personal data is scrubbed on the device**, before anything leaves it: emails, bearer tokens, JWTs, card numbers, ingest keys, `password=`-style values and credential-named attributes. The same rules as the .NET and JavaScript SDKs.

## Install

```bash
flutter pub add amiracle_monitoring
```

## Set up

The SDK sends to an AMiracle.Monitoring server. The app is registered there once, as its own entry (a Flutter app is separate from its backend, and gets a public native key and an error-tracking project but no server key); analytics is a separate opt-in (off unless the registration says so; see Analytics below).

Registering the app produces a file named `<app>.<env>.env` (the key is shown nowhere else): `AMIRACLE_INGEST_ENDPOINT` (when `INGEST_ENDPOINT` is set), `AMIRACLE_APP`, `AMIRACLE_ENV`, `AMIRACLE_PUBLIC_INGEST_KEY`, `SENTRY_DSN` and the trace sample ratio. `AMIRACLE_UMAMI_WEBSITE_ID` and `AMIRACLE_UMAMI_URL` are in it only when the app opted in to analytics; without that, no Umami website is created and analytics stays off in every build. A mobile app has no runtime environment, so the values are passed at build time. The short way is the file:

```bash
flutter build apk --dart-define-from-file=demo-app.production.env
```

or one `--dart-define` per value (add `AMIRACLE_RELEASE`, which is not in the file):

```bash
flutter build apk \
  --dart-define=AMIRACLE_APP=demo-app \
  --dart-define=AMIRACLE_ENV=production \
  --dart-define=AMIRACLE_RELEASE=1.0.0+2 \
  --dart-define=AMIRACLE_PUBLIC_INGEST_KEY=amk_pub_... \
  --dart-define=AMIRACLE_INGEST_ENDPOINT=https://ingest.example.com \
  --dart-define=SENTRY_DSN=https://<key>@errors-ingest.example.com/<project> \
  --dart-define=AMIRACLE_TRACE_PROPAGATION=api.demo.example \
  --dart-define=AMIRACLE_UMAMI_URL=https://stats-ingest.example.com \
  --dart-define=AMIRACLE_UMAMI_WEBSITE_ID=<website id>
```

The last two lines are for an app that opted in to analytics; leave them out otherwise (and drop the trailing backslash from the line before them).

The public key ships inside the app, so it is not a secret: it can only write, has its own daily quota and rate limit, and can be revoked on the server.

## Use

An app that does not yet route its own errors:

```dart
Future<void> main() => AMiracleMonitoring.run(() async => runApp(const App()));
```

An app that already has its own guard (here an `ErrorReporter` with a settable sink) keeps it and starts monitoring with `init`:

```dart
await AMiracleMonitoring.init();
ErrorReporter.sink = AMiracleMonitoring.errorSink;   // the one line
```

Anywhere in the app:

```dart
AMiracleMonitoring.log(LogLevel.warning, 'sync retried', {'attempt': 3});
AMiracleMonitoring.captureError(error, stack, source: 'sync');
AMiracleMonitoring.track('reward_redeemed', {'kind': 'star'});
```

### Traces and screens (0.2.0)

Three lines, each optional:

```dart
MaterialApp(navigatorObservers: [AMiracleMonitoring.navigatorObserver], ...)   // or go_router's `observers`
final api = AMiracleMonitoring.tracingClient();            // a package:http client; or wrap yours: tracingClient(inner)
final headers = AMiracleMonitoring.traceHeaders(uri);      // for dio and other clients: add these to the request
```

- **A screen visit is one trace.** Its root span `screen <route>` lasts until the next screen or the app pausing; `screen load <route>` ends at the first frame after the push. HTTP calls made during the visit are its children, and log records written during it carry its trace id, so OpenObserve shows them together.
- **Route names are anonymized**: UUIDs and numbers of 6+ digits become `:id` (`/child/:id`), the query is dropped. Name your routes (`RouteSettings.name`, or go_router paths); an unnamed route is `(unnamed)`. Dialogs do not count as screens. The name is also scrubbed like any text (an email or token in a route becomes `****`), in span names, attributes and the Umami page view alike. **Patterns cannot catch a child's name or other free-form path parameters**: never put them in a route name (use `/child/:id`-style routes and keep the value out of the name).
- **`traceparent` goes only to the hosts in `AMIRACLE_TRACE_PROPAGATION`**: exact host, any port. Nothing by default, never a third party by accident. List the app's own API, so its server spans join the device's trace.
- **Measurements** are attributes of the screen span when it ends: `frames.total`, `frames.slow` (build or raster over 16.7 ms), `frames.frozen` (over 700 ms) and `process.memory.rss` (not on the web). A public key cannot send metrics (spec A6), so dashboards read them from the spans.
- **`app start`** is a span from `init` to the first rasterized frame, with `app.start.ms`. It starts at `init`, the earliest point the package sees, not at process start: call `init` first thing in `main`. It is skipped when the first frame was already on screen before `init`.
- **Sampling**: `AMIRACLE_TRACE_SAMPLE_RATIO` (default 1) decides per screen visit. An unsampled visit still sends `traceparent` (flag `00`) and exports nothing.

### Analytics (0.2.0)

Off unless the app opted in: set `monitoring.analytics: true` in its manifest and provision again, which creates the Umami website and adds the two values to the provisioned file. On when both `AMIRACLE_UMAMI_URL` and `AMIRACLE_UMAMI_WEBSITE_ID` are set; `analytics: false` turns it off. Each screen visit is a page view of its anonymized route; `track(name, properties)` is an event on the current screen. Give the list of event names you use (`events: [...]`) and anything else is dropped with one warning. Properties must be strings, numbers or booleans; others are dropped, strings are scrubbed. Nothing is stored on the device; at most 20 requests wait, and a failed one is dropped, not retried.

Umami counts visitors from the IP address and user agent, never from an id on the device. For an app used by children, decide with the app's privacy policy whether analytics is on, and leave `analytics: true` out of its manifest (and the two settings out of its builds) where it must not be on. Turning it off later does not delete the website or its data in Umami; it only stops writing the values.

Every call is safe at any time: before `init`, without configuration, or after a failure it does nothing, and nothing ever throws into the app. `init` and `run` are safe to call twice (hot restart runs `main` again).

A crash is reported **once**. Sentry installs its own Flutter error handlers; the package takes them back out after Sentry starts, so the app's route (`run`'s handlers, or the app's own guard handing errors to `errorSink`) is the only one. Each error is also written to the logs with its GlitchTip event id, so a crash and the logs around it can be found together.

## Platforms

| Signal | Android, iOS, desktop | Web |
|---|---|---|
| Errors (GlitchTip) | yes | yes |
| Analytics (Umami) | yes | yes |
| Logs, traces (ingest gate) | yes, with the native key | **off**: a browser preflights a request that carries `Authorization`, and a native key's app has no origins, so the gate refuses it |

On the web the package starts no log or trace exporter when it is given a native key, and says so once on the console ("web builds need a browser key bound to their origin; logs and traces are off"). It does not retry forever against a gate that cannot answer.

## Settings

| `--dart-define` | Option in code | Meaning |
|---|---|---|
| `AMIRACLE_APP` | `app` | The registry name. Default `flutter-app`, with a warning. |
| `AMIRACLE_ENV` | `env` | Default `production`. |
| `AMIRACLE_RELEASE` | `release` | Shown on every log record and error. |
| `AMIRACLE_PUBLIC_INGEST_KEY` | `publicIngestKey` | Without it, logs are not exported. |
| `AMIRACLE_INGEST_ENDPOINT` | `ingestEndpoint` | Must be https, except to loopback and private addresses (a development stack, the Android emulator's `10.0.2.2`). |
| `SENTRY_DSN` | `sentryDsn` | Without it, errors are not reported. |
| `AMIRACLE_ENABLED` | `enabled` | `false` turns everything off. |
| | `traces` | `false` stops exporting spans (logs stay on). Default on wherever logs are exported. |
| `AMIRACLE_TRACE_SAMPLE_RATIO` | `traceSampleRatio` | 0 to 1, per screen visit. Default 1. |
| `AMIRACLE_TRACE_PROPAGATION` | `tracePropagation` | Comma-separated hosts that receive `traceparent`. Default none. |
| `AMIRACLE_UMAMI_URL` | `umamiUrl` | Umami's public ingest address. Same https rule as the endpoint. |
| `AMIRACLE_UMAMI_WEBSITE_ID` | `umamiWebsiteId` | From the provisioned file. |
| | `analytics` | `false` turns analytics off. |
| | `events` | When given, `track()` sends only these names. |

Code options win over `--dart-define` values. A bad value is a console warning and a safe default, never a crash. One console line at start says what is on.

## Offline and limits

- Logs and spans each wait in memory while the device is offline: at most **1,000 records or about 1 MB** per signal (an estimate; mostly non-Latin text can take up to 3x that). When full, **new** records are dropped. They are lost if the app is killed before it reconnects.
- Logs go out in batches of 100, or every 5 seconds, and are flushed when the app is paused.
- On 429 or 5xx the exporter backs off from 5 seconds, doubling, to at most 5 minutes, and honours `Retry-After`. If the gate refuses the key (401/403), export stops for the session.
- Crashes are kept on the device by Sentry and sent on the next start.
- Scrubbing a message takes about a millisecond even at the 16 KB cap. A longer message is cut to 16 KB.
- Error reports: `extra`, app-set `contexts` and breadcrumb `data` are scrubbed to a bounded depth (3 levels, 5 list items, 10 keys per object, 20 top-level keys, 300 characters per string, byte buffers never read). Credential-named keys are dropped at every level; deeper values become `[truncated]`. Breadcrumb `url`, `to` and `from` are anonymized and lose their query.
- Native layer: events built by the platform SDKs themselves (NDK crashes, ANRs, app hangs) do not pass through the Dart scrubbing. Release-health session tracking is switched off. What else those events carry has not been checked on a device yet.

## Not in this version

- **Metrics from the device.** A public key may not send metrics (spec A6); measurements travel as span attributes instead.
- **Automatic HTTP spans for dio or other clients.** Wrap with `tracingClient` (package:http) or add `traceHeaders` yourself; the second gives the backend the trace id but records no client span.
- **Device model** in log records (it needs a plugin); errors carry Sentry's full device context.
- **Native symbol upload** (Android NDK and iOS dSYMs to GlitchTip) is a build step per app: `sentry-cli debug-files upload` against the GlitchTip project, in the app's release pipeline.

## Tests

```bash
flutter test        # unit tests, no device or network
```

The end-to-end contract (a sample app against a running server) is run from the server's repository.
