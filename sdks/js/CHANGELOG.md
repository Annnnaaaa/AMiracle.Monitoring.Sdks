# Changelog

## 0.2.3 (2026-12-20)

- First version published by GitHub Actions, with npm provenance. No code changes. The package metadata gains a homepage, issue link and author, and loses a `main` entry that pointed at a file that does not exist. (0.2.2 was never published.)

## 0.2.1 (2026-12-20)

- **Renamed to `@a-miracle/monitoring`**, published on npmjs.com. Earlier builds were `@annnnaaaa/monitoring` on a private registry: an app replaces the old name in its `package.json` and imports; nothing else changes.
- Sentry 11.8 -> 11.22: its `glob` and `minimatch` dependencies had moderate npm audit advisories, which installing this package reported too.

## 0.2.0 (2026-11-28)

- **Session replay and heatmaps** (browser, Next.js and Express tunnel). Off until the app's registration on the server says otherwise (`monitoring.replay` with mode `errors` or `sample`, `monitoring.heatmaps`), changed live without a redeploy. All text, inputs and every attribute off a structural allowlist are always masked (ids and anchors become per-page tokens), images, video, canvas and iframes are blocked, URLs are anonymized; `data-amiracle-unmask` shows an element's own text. Recordings go to Umami through the tunnel (new kinds `/_m/c` settings, `/_m/v` visit token, `/_m/r` pieces; replay has its own 20 requests a minute bucket). Errors carry the GlitchTip tag `replay` with the link. New options `replay` and `replayConsent`, new export `setReplayConsent`, script tag `data-replay="false"` (the script-tag build has heatmaps but no recorder). Lazy loader chunk 2.7 KB and recorder chunk 28.0 KB gzipped; first load +0.54 KB (measured 13.66 -> 14.20 KB gz; the earlier 13.0 KB figure predated other changes and was not re-measured until 2026-11-28).
- **Action for Next.js and Express apps:** the tunnel route now needs `GET` as well as `POST`: `export { GET, POST } from "@a-miracle/monitoring/next/tunnel"`; Express `app.all("/_m/:kind", amiracleTunnel())`. Without it replay and heatmaps stay off; nothing else changes.
- **Breaking: browser traces are off by default.** `initMonitoring({ traces })` and the script tag's `data-traces` now default to `false`; pass `traces: true` / `data-traces="true"` to keep them. The pilot measured about +100 ms total blocking time with traces on (decided 2026-10-31).
- Under Node/Next.js, a server span that the sample ratio drops is recorded but not sampled, so `http.server.request.duration` counts every request (it used to count only sampled ones); nothing extra is exported.
- Browser traces: the last flush at page hide is budgeted. One 60 KB budget covers the whole hide episode (visibilitychange or pagehide), fetch/XHR and still-open spans go first, spans that do not fit are dropped (`droppedAtHide()`), and batches are 64 spans, so the browser's 64 KB beacon limit no longer loses the final payload whole.
- Analytics: `document.title` is scrubbed and capped at 500 characters before it is sent.
- Breadcrumb and event-extra scrubbing is one bounded implementation shared by browser, Node and edge: depth, array items, object keys, top-level keys and string length are capped, and Buffers/TypedArrays/ArrayBuffers become `[binary N bytes]` instead of being walked.

## 0.1.0

First version. Entry points `browser`, `node` (and `node/register`), `edge`, `tunnel`, `next` (and `next/tunnel`) and `script`. Traces, logs and metrics to the ingest gate on OpenTelemetry 0.223 / 2.12; errors to GlitchTip on Sentry 11.8, with debug-id source maps for Next.js builds (`amiracle-next-build`); cookieless analytics and web vitals to Umami; Next.js's `onRequestError` for the errors it catches itself. Scrubbing before anything leaves the process or the browser, URL anonymization, tunnel mode by default. Browser first load 13.0 KB gzipped, errors and traces loaded lazily (README "Bundle size").
