# @a-miracle/monitoring

AMiracle.Monitoring for JavaScript: Node, Next.js, Express, edge runtimes (Cloudflare Workers, Vercel Edge), browsers and plain `<script>`-tag sites.

- **Traces, logs and metrics** through the ingest gate as OTLP, on the official OpenTelemetry SDKs.
- **Errors** to GlitchTip through the official Sentry SDKs, with source maps for Next.js builds.
- **Usage analytics and web vitals** to Umami, cookieless, Do Not Track respected.
- **Personal data scrubbed before anything leaves the process or the browser**: the same rules as the .NET and Flutter SDKs.

## Install

```bash
npm install @a-miracle/monitoring
```

To try an unpublished change, pack it locally instead:

```bash
npm ci && npm run build && mkdir -p artifacts && npm pack --pack-destination artifacts
npm install /path/to/artifacts/a-miracle-monitoring-<version>.tgz   # in the app
```

The SDK sends to an AMiracle.Monitoring server. Registering the app there (a web app with its origins, or a service) produces a file that holds every setting below.

## Settings

The same names as the .NET package, read from the environment on servers:

| Variable | Meaning |
|---|---|
| `AMIRACLE_APP`, `AMIRACLE_ENV`, `AMIRACLE_RELEASE` | Who is reporting. `app` and `env` are stamped again by the gate from the key. |
| `AMIRACLE_INGEST_KEY` | Server key. Never sent to a browser. |
| `AMIRACLE_INGEST_ENDPOINT` | The ingest gate (`https://ingest.<domain>`). |
| `SENTRY_DSN` | The GlitchTip project. |
| `AMIRACLE_UMAMI_WEBSITE_ID`, `AMIRACLE_UMAMI_URL` | Analytics, for apps with origins. |
| `AMIRACLE_TRACE_SAMPLE_RATIO` | Head sampling, `0`..`1` (default `1`). |
| `AMIRACLE_TRACE_PROPAGATION` | Extra hosts that receive `traceparent` (comma-separated). Never third parties by default. |
| `AMIRACLE_ENABLED` | `false` turns everything off. |

No key, DSN or website id means that feature does nothing. A bad value is a warning and a safe default, never a crash. One startup line says what is on.

## Next.js

```ts
// instrumentation.ts
export { register, onRequestError } from "@a-miracle/monitoring/next";
```

**List your backend's host in `AMIRACLE_TRACE_PROPAGATION`** (for example the API that server components and route handlers call): the server sends `traceparent` only to listed hosts, so without it the backend's spans start traces of their own.

`onRequestError` reports what Next.js catches itself (route handlers, server components, server actions, middleware) to GlitchTip, tagged with the route, the method, the anonymized path and the request's trace.

```ts
// next.config.ts
import { withAMiracle } from "@a-miracle/monitoring/next";
export default withAMiracle({ /* your config */ });
```

```ts
// app/%5Fm/[kind]/route.ts   ("%5F" is how Next names a folder starting with "_")
export { GET, POST } from "@a-miracle/monitoring/next/tunnel";
```

(`GET` serves the replay settings, `POST` everything else. A route file that exports only `POST` still works for errors and analytics, but replay and heatmaps then stay off.)

```tsx
// a client component in the root layout
"use client";
import { initMonitoring } from "@a-miracle/monitoring/browser";
initMonitoring({ app: "example-app", env: "production", release: process.env.NEXT_PUBLIC_RELEASE });
```

**Source maps:** build with `amiracle-next-build` instead of `next build`. With `SENTRY_AUTH_TOKEN`, `SENTRY_URL` and `AMIRACLE_RELEASE` set, it uploads the browser source maps to GlitchTip (matched by debug id) and then deletes them from `.next/static`, so they are never served. Without them, the build succeeds with no maps and one warning.

## Tunnel mode (the default) and direct mode

**Tunnel:** the browser sends everything to the app's own `/_m/<kind>` route (under a Next.js `basePath` too); the server keeps these requests out of the app's traces. A custom `tunnel` path works but its requests are traced like any other route; the server forwards it with **its** credentials to the gate, GlitchTip and Umami. The browser holds no key, no DSN and no website id (only the replay viewer link that the error reports carry contains the id), ad blockers see a first-party request, and the visitor's IP never reaches a third party. Limits: same origin only, 256 KB per request, about 30 requests a minute per visitor (replay has its own bucket of 20 a minute), fixed destinations (a DSN, website id, app or environment in the body is overwritten).

**Direct:** for static sites with no server. The browser uses the app's public key (bound to its origins), its DSN and its website id:

```ts
initMonitoring({
  app: "promo", transport: "direct",
  ingestUrl: "https://ingest.example.com", publicKey: "amk_pub_...",
  dsn: "https://<key>@errors-ingest.example.com/<project>",
  umamiUrl: "https://stats-ingest.example.com", umamiWebsiteId: "<id>",
});
```

## Node and Express

```ts
// first import of the process
import { startMonitoring } from "@a-miracle/monitoring/node";
startMonitoring();
```

or `node --import @a-miracle/monitoring/node/register app.js`. The tunnel for an Express app that serves a browser front end:

```ts
import { amiracleTunnel } from "@a-miracle/monitoring/tunnel";
app.all("/_m/:kind", amiracleTunnel());   // GET (replay settings) as well as POST
```

Mount the tunnel **before** any body parser (`express.json()`, `bodyParser`, `compression` inflating requests): replay pieces reach `/_m/r` gzipped, and a parser that inflates or consumes the body first breaks them.

Errors the app handles itself never reach a process-level handler; Express turns every thrown error into a handled 500. Report them with `captureError`:

```ts
import { captureError } from "@a-miracle/monitoring/node";
app.use((err, req, res, next) => { captureError(err); res.status(500).end(); });
```

The SDK opts into the stable HTTP semantic conventions (`http.server.request.duration`, as the .NET SDK and the platform's alert rules use) unless `OTEL_SEMCONV_STABILITY_OPT_IN` is already set, and honours `OTEL_METRIC_EXPORT_INTERVAL`. Error reports carry no source code lines: code can hold credentials written into it.

Serverless handlers wrap their work in `flushAfter(...)` so telemetry leaves before the function freezes.

## Edge (Cloudflare Workers, Vercel Edge)

```ts
import { withMonitoring } from "@a-miracle/monitoring/edge";
export default withMonitoring({ async fetch(request, env, ctx) { /* ... */ } });
```

Settings come from the Worker's `env` bindings, with the same names. Each request is a trace; `getActiveSpan()` is its span, to mark it (`getActiveSpan()?.setAttribute("order.kind", "pickup")`) or read its trace id. Console calls made during a request are its logs: `console.info({ orderId }, "order placed")` keeps the properties as attributes (credential-named ones masked, text scrubbed, at most 200 per request). Each request also records `http.server.request.duration`. Workers need the `nodejs_compat` compatibility flag.

## A plain `<script>` tag

```html
<script src="/amiracle-monitoring.js" data-app="promo" data-transport="direct"
        data-ingest-url="https://ingest.example.com" data-public-key="amk_pub_..."></script>
```

`data-errors="false"` (and the other feature switches, `data-replay="false"` included) turns a feature off. The script-tag build has heatmaps but **no replay recorder** in this version: rrweb is not in `amiracle-monitoring.js` (it would load on every page). Static sites cannot record replays yet. Without `data-app` nothing runs, with one console warning.

## In the browser

```ts
initMonitoring({ app, env, release, errors, analytics, vitals, traces, replay, replayConsent, events, allowQuery, anonymizeUrl });
// errors, analytics and vitals are on by default; traces is OFF: pass `traces: true` (script tag: data-traces="true")
// replay (heatmaps too) is on in code (script tag: data-replay="false" turns it off), but records nothing unless the
// app's Monitoring settings say so; it follows analytics and Do Not Track. Optional consent gate:
// `replayConsent: () => boolean`, or call `setReplayConsent(true)` (exported) once the visitor agrees.
track("offer_viewed", { category: "phones" });   // primitives only; `events` restricts the names
captureError(error);
```

- **URLs are anonymized** before anything leaves the browser: UUIDs and numeric ids of 6+ digits become `:id`, query values are dropped except `allowQuery` (default `lang`).
- **A page view** is sent only when the anonymized path changes, not for hash or query changes. Calling `initMonitoring` twice (React StrictMode, hot reload) changes nothing.
- **Analytics** uses no cookies and no storage, and respects Do Not Track by default.
- **Browser traces are off by default** (decided 2026-10-31) to keep the browser lighter: the OpenTelemetry web SDK is about 24 KB of the 77 KB the pilot added, though most of the pilot's roughly +100 ms total blocking time is Sentry, not traces. Without them the link from a browser click to the server trace is lost: server spans start traces of their own. Apps that want that link set `traces: true` (or `data-traces="true"`).
- **On tab close** the last spans and vitals go out with `sendBeacon`.

## Session replay and heatmaps

Replays show what a visitor did around an error, with **all text and inputs masked**. They are watched in Umami (`stats.<domain>`, the website's Replays and Heatmaps tabs). The SDK ships the recorder; **what is recorded is a setting in the app's registry file and changes live, with no redeploy of the app.**

| Mode | What happens |
|---|---|
| `off` (platform default) | Nothing is recorded. An app with no `replay:` block records nothing. |
| `errors` | The recorder runs in the share of visits picked by `share`, keeping the last `before_error` of the visit in memory. Nothing leaves the browser until an error is reported; then the buffer and the next `after_error` are sent (a second error extends it once). The unit is the page load. |
| `sample` | The picked share of visits is recorded and sent every 10 s, up to `max_length`. Measure real sizes first. |

```yaml
# the app's registration on the server
monitoring:
  replay:
    mode: errors        # off | errors | sample
    share: 1.0          # errors: share of visits that run the recorder; sample: share recorded
    before_error: 60s   # at most 5m
    after_error: 30s
    max_length: 15m     # sample mode
    hide: [".private-note"]   # extra CSS selectors, blocked entirely
  heatmaps:
    enabled: true       # off by default
    share: 0.1
  retention:
    replay: 30d
```

The server holds platform defaults for every field; the app's block overrides field by field. After a change, browsers see it within about 5-10 minutes (settings are cached for 5 minutes per browser and per server), while `off` takes effect in Umami at once (it stops accepting recordings).

**Always masked, under every setting** (no setting or dashboard value turns it off): every input value, every text node, and every attribute that is not a known structural one (`class`, `type`, `role`, sizes, boolean states, ARIA states such as `aria-expanded`) or a URL: `placeholder`, `title`, `alt`, `aria-*` text, `value`, `data-*`, `<meta content>`, `name`, `datetime` and custom elements' own attributes included. **Blocked** (an empty box of the same size): `img`, `video`, `audio`, `picture`, `svg image`, `canvas`, `iframe`, `object`, `embed`, `input[type="image"]` and the app's `hide` selectors. URLs go through the same anonymizer as analytics (ids become `:id`, query values dropped, the hash replaced by a token); `url(...)` in an element's inline style is replaced by `none`. Text added later (typing, lists loaded after the first snapshot) is masked the same way.

**Showing text on purpose:** `data-amiracle-unmask` on an element shows only that element's **own direct text** and its own `aria-label` and `title`, never its descendants' text and never an input's value. Use it for labels you control (a button caption, a heading you wrote).

> **Warning:** HTML sanitizers (DOMPurify and similar) keep `data-*` attributes by default. If the app renders user-supplied or sanitized HTML, **strip `data-amiracle-unmask` from it** (for DOMPurify, a hook or `FORBID_ATTR: ["data-amiracle-unmask"]`); otherwise a visitor's own text could be unmasked in that element.

On recorded pages, ids and anchors are replaced by tokens: `id`, `for`, `aria-labelledby` and the other id references, and every `#fragment` in a URL, become the same per-page token (`m` and a short hash), so references still line up but a heading's slug (`#my-private-thought`) never shows. Stylesheet rules that select by `#id` do not match in the replay.

**Consent and switches:**

- Replay follows analytics: with `analytics: false` or Do Not Track set, nothing is recorded (heatmaps too).
- `replay: false` in `initMonitoring` (script tag: `data-replay="false"`) turns replay and heatmaps off in the code. Default is on in code, but nothing records until the app's settings say so.
- Optional consent gate: `initMonitoring({ replayConsent: () => hasConsent() })` or `setReplayConsent(true | false)` (exported from `@a-miracle/monitoring/browser`). A withdrawn consent stops recording and drops what is buffered; it does not resume on the same page.
- Nothing is written to cookies or browser storage.
- The error report in GlitchTip carries the tag `replay` with the link to the replay in Umami, when a replay covers it.
- If the settings request fails or answers something unexpected, nothing records and the rest of the SDK is unaffected.
- Safari before 16.4 sends neither `Sec-Fetch-Site` nor `Origin` on a same-origin GET, so the tunnel refuses `/_m/c` (403) and nothing is recorded there: it fails closed.

## Bundle size

Measured by `test/bundle-size.test.ts` (an app bundled with esbuild, minified, gzipped), 2026-11-28:

| What | Size | When it loads |
|---|---|---|
| Entry, analytics, vitals, OpenTelemetry API | 14.2 KB | every page. Replay added +0.54 KB (measured 13.66 -> 14.20 KB gz); the earlier 13.0 KB figure predated other changes and was not re-measured until 2026-11-28 |
| Errors (Sentry browser SDK) | 31.8 KB | lazily, after `initMonitoring`, when errors are on |
| Traces (OpenTelemetry web SDK) | 20.0 KB | lazily, only when `traces: true` |
| Replay loader: settings, visit token, heatmaps, pieces | 2.7 KB | lazily, after `load` and an idle moment, when `replay` (default on) and analytics are on |
| Masked recorder (rrweb 2.0.1 and the masking) | 28.0 KB | lazily, only in a visit picked to record |
| Total | 96.7 KB | |

The design's budget was 15 KB for errors, analytics and vitals together; Sentry's SDK alone exceeds it. Whether to accept that or trim Sentry is still open. The test fails if any part grows past its limit.

## Local development

Live traces and logs with no key and no stack: run the standalone .NET Aspire Dashboard (spec D11) and point the app at its OTLP/HTTP port.

```bash
docker run --rm -it -p 18888:18888 -p 4318:18890 mcr.microsoft.com/dotnet/aspire-dashboard:latest
```

```bash
AMIRACLE_INGEST_ENDPOINT=http://localhost:4318 node app.js
```

To a loopback endpoint with no key, telemetry is exported without credentials, which is what the dashboard expects. A non-local endpoint with no key exports nothing, with one warning. The dashboard UI is on `http://localhost:18888`.

## Tests

```bash
npm test                 # including the Next.js fixture build (install its dependencies first: npm ci in test/fixtures/next-app) and the bundle sizes
npm run typecheck
```

The end-to-end contract (sample apps against a running server) is run from the server's repository.
