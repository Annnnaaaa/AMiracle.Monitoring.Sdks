// Exceptions go through the official Sentry browser SDK. Tunnel mode uses Sentry's own `tunnel`
// option (brief, Step 3/4) so the envelope is POSTed to our same-origin `/_m/e` instead of
// straight to GlitchTip -- no DSN (a secret-shaped value, global constraints "only non-secret
// values reach a browser... never a DSN") needs to reach the page for that to work, so `Sentry.init`
// is given a syntactically valid but inert placeholder DSN; the tunnel rewrites the envelope's own
// `dsn` header field to this app's real one before forwarding (tunnel/forward.ts,
// `rewriteEnvelopeDsn`), so the placeholder's content never matters. Direct mode passes the real
// (public) DSN the caller supplied instead and sends straight to GlitchTip.
//
// Scrubbing mirrors node/sentry.ts (Errors.cs/Pii.cs): `sendDefaultPii` stays off, breadcrumb and
// event text goes through `scrubText`, URLs go through the caller's `anonymize`. Review Focus 3
// ("500 large breadcrumbs ... envelope under 256 KB") adds two caps beyond `scrubText`'s own
// 16 KB-per-string ceiling: `maxBreadcrumbs: 50` (Sentry's own queue) and a much smaller
// per-field length cap below -- 50 breadcrumbs at 16 KB each would still be 800 KB.

import * as Sentry from "@sentry/browser";
import { trace } from "@opentelemetry/api";
import { capLength, MAX_FIELD_LENGTH, MAX_TOP_LEVEL_KEYS, scrubBounded } from "../core/bounded-scrub.js";
import { isSensitiveName, scrubText } from "../core/scrub.js";
import { onErrorReported } from "./replay/link.js";

/** A syntactically valid DSN (scheme, public key, numeric project id) that is never actually
 *  used to reach GlitchTip: tunnel mode's envelope goes to the `tunnel` URL instead, and the
 *  tunnel server rewrites this value away before forwarding it anywhere. */
export const TUNNEL_PLACEHOLDER_DSN = "https://0000000000000000000000000000000f@o0.ingest.amiracle.invalid/0";

const MAX_BREADCRUMB_FIELD_LENGTH = MAX_FIELD_LENGTH;
const MAX_MESSAGE_LENGTH = 2000;
const MAX_BREADCRUMBS = 50;

export const TRACE_ID_TAG = "otel.trace_id";
export const SPAN_ID_TAG = "otel.span_id";
/** The Umami replay page of the recording that covers the error (replay/link.ts). */
export const REPLAY_TAG = "replay";

export interface ErrorsConfig {
  app: string;
  env: string;
  release: string;
  transport: "tunnel" | "direct";
  tunnel: string;
  dsn?: string;
  anonymize: (url: string) => string;
}

export interface ErrorsHandle {
  captureError(error: unknown): void;
}

/** Undefined when there is nothing to report to: tunnel mode always has somewhere to send
 *  (the tunnel itself), direct mode needs a real DSN (global constraints: inert without
 *  configuration). */
export function startErrors(config: ErrorsConfig): ErrorsHandle | undefined {
  if (config.transport === "direct" && !config.dsn) return undefined;

  Sentry.init({
    dsn: config.transport === "tunnel" ? TUNNEL_PLACEHOLDER_DSN : config.dsn,
    tunnel: config.transport === "tunnel" ? `${config.tunnel}/e` : undefined,
    release: config.release,
    environment: config.env,
    // No user, cookies, headers or query params from Sentry's own data-collection layer (v11
    // replaced `sendDefaultPii` with this, same as node/sentry.ts); scrubRequestUrl/scrubBreadcrumb
    // below apply this package's own rules on top.
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, urlQueryParams: false, stackFrameVariables: false },
    maxBreadcrumbs: MAX_BREADCRUMBS,
    attachStacktrace: true,
    // Tracing is this package's own OpenTelemetry web SDK's job (traces.ts): leaving
    // tracesSampleRate/tracesSampler unset keeps Sentry's own tracing off by default, and this
    // makes sure Sentry never adds its own sentry-trace/baggage headers alongside ours.
    tracePropagationTargets: [],
    // Session tracking (the "BrowserSession" default integration) sends its own envelope,
    // independent of any error, on a schedule this package's spec says nothing about; dropped
    // rather than left to run unconfigured.
    integrations: (defaults) => defaults.filter((integration) => integration.name !== "BrowserSession"),
    beforeSend: (event) => scrubEvent(event, config),
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb, config),
  });

  Sentry.setTag("app", config.app);

  return {
    captureError(error: unknown) {
      try {
        Sentry.captureException(error);
      } catch {
        // Telemetry never throws into the app (global constraints).
      }
    },
  };
}

function scrubEvent(event: Sentry.ErrorEvent, config: ErrorsConfig): Sentry.ErrorEvent {
  attachTraceContext(event);
  scrubRequestUrl(event, config);
  scrubExceptionText(event);
  scrubTags(event);
  event.tags = { ...event.tags, app: config.app };
  // Last, so only an event that is actually leaving (past dedupe and the event filters, which run
  // before beforeSend) starts or extends a replay, and the link is added after the tag scrubbing.
  const { replayUrl } = onErrorReported(event);
  if (replayUrl) event.tags[REPLAY_TAG] = replayUrl;
  return event;
}

/** One trace ID everywhere: matches node/sentry.ts's attachTraceContext for the same reason --
 *  GlitchTip's trace context matches OpenObserve, and the tag makes it searchable there. */
function attachTraceContext(event: Sentry.ErrorEvent): void {
  const span = trace.getActiveSpan();
  if (!span) return;
  const ctx = span.spanContext();
  event.contexts = { ...event.contexts, trace: { ...event.contexts?.trace, trace_id: ctx.traceId, span_id: ctx.spanId } };
  event.tags = { ...event.tags, [TRACE_ID_TAG]: ctx.traceId, [SPAN_ID_TAG]: ctx.spanId };
}

function scrubRequestUrl(event: Sentry.ErrorEvent, config: ErrorsConfig): void {
  if (!event.request?.url) return;
  event.request = { ...event.request, url: config.anonymize(event.request.url), query_string: undefined, cookies: undefined };
}

function scrubExceptionText(event: Sentry.ErrorEvent): void {
  if (event.message) event.message = capLength(scrubText(event.message), MAX_MESSAGE_LENGTH);
  for (const ex of event.exception?.values ?? []) {
    if (ex.value) ex.value = capLength(scrubText(ex.value), MAX_MESSAGE_LENGTH);
  }
}

function scrubTags(event: Sentry.ErrorEvent): void {
  if (!event.tags) return;
  for (const [key, value] of Object.entries(event.tags)) {
    if (key.startsWith("otel.")) continue;
    if (isSensitiveName(key)) {
      delete event.tags[key];
    } else if (typeof value === "string") {
      event.tags[key] = capLength(scrubText(value), MAX_BREADCRUMB_FIELD_LENGTH);
    }
  }
}

/** Breadcrumbs reach GlitchTip without passing through the Collector's own PII rules, so they get
 *  the same treatment node/sentry.ts gives them: a credential-named data key is dropped outright,
 *  a top-level `url`/`to`/`from` value is anonymized rather than merely scrubbed, and every string
 *  is capped well below `scrubText`'s 16 KB so `maxBreadcrumbs: 50` bounds the envelope's total
 *  size. Review fix: Sentry's default `consoleIntegration` breadcrumb carries the RAW
 *  `console.log` arguments in `data.arguments` -- an array, not a string, which used to pass
 *  straight through unscrubbed and uncapped (an email in `console.log("user", email)` leaked;
 *  500 large `console.log` calls blew past 256 KB). Every non-string value now goes through
 *  `scrubBounded` (core/bounded-scrub.ts, shared with Node and edge), which recurses into arrays/objects with a bounded depth, item count and
 *  per-string length, instead of only the top-level string branch this used to have. */
function scrubBreadcrumb(breadcrumb: Sentry.Breadcrumb, config: ErrorsConfig): Sentry.Breadcrumb {
  let data: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(breadcrumb.data ?? {})) {
    if (isSensitiveName(key)) continue;
    data ??= {};
    if (Object.keys(data).length >= MAX_TOP_LEVEL_KEYS) break;
    if (typeof value === "string") {
      const scrubbed = key === "url" || key === "to" || key === "from" ? config.anonymize(value) : scrubText(value);
      data[key] = capLength(scrubbed, MAX_BREADCRUMB_FIELD_LENGTH);
    } else {
      data[key] = scrubBounded(value, 0);
    }
  }
  return {
    ...breadcrumb,
    message: breadcrumb.message ? capLength(scrubText(breadcrumb.message), MAX_BREADCRUMB_FIELD_LENGTH) : breadcrumb.message,
    data,
  };
}
