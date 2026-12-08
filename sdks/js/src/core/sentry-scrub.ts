// Shared Sentry event scrubbing, used by node/sentry.ts and edge/sentry.ts (review fix: ~80
// lines of this were copied verbatim between the two -- SAFE_HEADERS, the request/exception/tag/
// breadcrumb scrubbing, and the options skeleton). Port of
// sdks/dotnet/AMiracle.Monitoring.AspNetCore/Errors.cs and Pii.cs.
//
// Only `@sentry/core` types here, no Node-only or Workers-only imports (ruling: this file must
// run in Node, Cloudflare Workers and Vercel Edge alike): the OTel-specific "which span is
// active right now" lookup (`trace.getActiveSpan()`) stays in node/sentry.ts, which calls
// `applyTraceTags` here with the ids it already resolved; edge/sentry.ts does the equivalent with
// its own tracer's ids. Likewise the Node-only `OtelHandle.incomingRequests` snapshot lookup
// stays in node/sentry.ts, which passes the resolved `{method, url, headers}` snapshot into
// `scrubRequest` here instead of this file knowing anything about `OtelHandle`.

import type { Breadcrumb, ErrorEvent, RequestEventData } from "@sentry/core";
import { capLength, scrubBoundedRecord } from "./bounded-scrub.js";
import { isSensitiveName, scrubText } from "./scrub.js";
import type { Settings } from "./settings.js";

export const TRACE_ID_TAG = "otel.trace_id";
export const SPAN_ID_TAG = "otel.span_id";

/** Headers worth keeping for debugging that do not identify the visitor by themselves. Exported
 *  only so a test can prove this allow-list is load-bearing by calling `scrubRequest` with a
 *  deliberately permissive one and checking the leak assertion then fails; not part of this
 *  package's public configuration surface. */
export const SAFE_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "user-agent",
  "accept",
  "accept-encoding",
  "accept-language",
  "content-type",
  "content-length",
]);

/** A request snapshot from a side channel that is not itself `event.request` -- Node's
 *  `OtelHandle.incomingRequests` WeakMap (a plain `node:http` server has no framework request
 *  object of its own for Sentry to read); edge callers have no need for this (the real `Request`
 *  is already in hand, so `event.request` is populated directly) and pass `undefined`. */
export interface RequestSnapshot {
  method?: string;
  url?: string;
  headers: Record<string, string>;
}

/** One trace id everywhere: GlitchTip's trace context matches OpenObserve, and the tag makes it
 *  searchable. Takes the ids directly rather than looking them up itself, so this file needs no
 *  OTel API dependency -- each caller resolves "the active trace" its own way (Node: the active
 *  OTel span; edge: its own tracer's current span) and hands the ids over. */
export function applyTraceTags(event: ErrorEvent, traceId: string | undefined, spanId: string | undefined): void {
  if (!traceId || !spanId) return;
  event.contexts = { ...event.contexts, trace: { ...event.contexts?.trace, trace_id: traceId, span_id: spanId } };
  event.tags = { ...event.tags, [TRACE_ID_TAG]: traceId, [SPAN_ID_TAG]: spanId };
}

/**
 * `sendDefaultPii`/`dataCollection: false` still leaves room for a framework (or, on the edge, the
 * SDK's own request-data integration) to attach the query string and headers such as Cookie or
 * X-Forwarded-For -- kept only to `allowHeaders`, scrubbed even those (a User-Agent is
 * client-controlled text), with cookies and server env dropped outright. `allowHeaders` defaults
 * to `SAFE_HEADERS`; the only other caller is each entry point's own mutation-check test, which
 * passes an intentionally permissive list.
 */
export function scrubRequest(event: ErrorEvent, allowHeaders: ReadonlySet<string> = SAFE_HEADERS, snapshot?: RequestSnapshot): void {
  if (!event.request && !snapshot) return;

  const headerSource = { ...snapshot?.headers, ...event.request?.headers };
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(headerSource)) {
    if (allowHeaders.has(key.toLowerCase()) && typeof value === "string") headers[key] = scrubText(decode(value));
  }

  // snapshot.url is the raw request url (path + query, exactly as received); Sentry's own
  // normalizedRequest.url is already split from its query string, so preferring it here would
  // scrub a url with no query left in it to find a credential in.
  const url = snapshot?.url ?? event.request?.url;
  const queryString = queryToString(event.request?.query_string);

  event.request = {
    method: event.request?.method ?? snapshot?.method,
    url: url ? scrubText(decode(url)) : undefined,
    query_string: queryString ? scrubText(decode(queryString)) : undefined,
    headers,
    // Cookies and server env (REMOTE_ADDR and friends) never leave the process.
    cookies: undefined,
    env: undefined,
  };
}

/** "Bearer%20abc" in a path would slip past the patterns while encoded. */
function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function queryToString(query: RequestEventData["query_string"]): string {
  if (!query) return "";
  if (typeof query === "string") return query;
  if (Array.isArray(query)) return new URLSearchParams(query).toString();
  return new URLSearchParams(query).toString();
}

/** The event's own text: message and exception messages. */
export function scrubExceptionText(event: ErrorEvent): void {
  if (event.message) event.message = scrubText(event.message);
  for (const ex of event.exception?.values ?? []) {
    if (ex.value) ex.value = scrubText(ex.value);
  }
}

/** Structured properties become searchable tags; credential-named tags are removed. */
export function scrubTags(event: ErrorEvent): void {
  if (!event.tags) return;
  for (const [key, value] of Object.entries(event.tags)) {
    if (key.startsWith("otel.")) continue;
    if (isSensitiveName(key)) {
      delete event.tags[key];
    } else if (typeof value === "string") {
      event.tags[key] = scrubText(value);
    }
  }
}

/**
 * Breadcrumbs reach GlitchTip without passing the Collector, so they get the same rules: a
 * credential-named data key is dropped outright (its value is not just masked), every other
 * value gets the text rules. Bounded (review C1): this runs synchronously inside the app's own
 * `console.*` call, so depth, items, keys and string length are capped; see bounded-scrub.ts.
 */
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  const data = breadcrumb.data ? scrubBoundedRecord(breadcrumb.data, { error: "object" }) : undefined;
  return {
    ...breadcrumb,
    message: breadcrumb.message ? capLength(scrubText(breadcrumb.message)) : breadcrumb.message,
    data: data && Object.keys(data).length > 0 ? data : undefined,
  };
}

/** Everything `beforeSend` does, composed: tag the active trace (when the caller resolved one),
 *  scrub the request, the exception text and the tags, then stamp `app`. */
export function scrubEvent(
  event: ErrorEvent,
  settings: Settings,
  allowHeaders: ReadonlySet<string>,
  trace?: { traceId: string; spanId: string },
  snapshot?: RequestSnapshot,
): ErrorEvent {
  if (trace) applyTraceTags(event, trace.traceId, trace.spanId);
  scrubRequest(event, allowHeaders, snapshot);
  scrubExceptionText(event);
  scrubTags(event);
  if (event.extra) event.extra = scrubBoundedRecord(event.extra, { error: "object" });
  event.tags = { ...event.tags, app: settings.app };
  return event;
}

/** The Sentry client options every entry point shares -- everything except `dsn` and any
 *  SDK-specific extras (Node's Express/http integrations, Cloudflare's `enableOpenTelemetrySetup`,
 *  ...), which stay with each caller. `resolveTrace`/`resolveSnapshot` are called lazily, once per
 *  event, because "the active trace"/"the current request snapshot" are only known at capture
 *  time, not when these options are built. */
export function sharedSentryOptions(
  settings: Settings,
  allowHeaders: ReadonlySet<string> = SAFE_HEADERS,
  resolveTrace?: () => { traceId: string; spanId: string } | undefined,
  resolveSnapshot?: () => RequestSnapshot | undefined,
): {
  release: string;
  environment: string;
  serverName: string;
  dataCollection: {
    userInfo: boolean;
    cookies: boolean;
    httpHeaders: boolean;
    urlQueryParams: boolean;
    stackFrameVariables: boolean;
  };
  attachStacktrace: boolean;
  tracesSampleRate: number;
  tracePropagationTargets: never[];
  beforeSend: (event: ErrorEvent) => ErrorEvent;
  beforeBreadcrumb: (breadcrumb: Breadcrumb) => Breadcrumb;
} {
  return {
    release: settings.release,
    environment: settings.env,
    serverName: settings.app, // not the host name
    // No user, cookies, headers or query params from Sentry's own data-collection layer;
    // scrubEvent/scrubBreadcrumb above apply this package's own rules on top of that, so Sentry's
    // automatic collection is turned off entirely rather than relied on.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      urlQueryParams: false,
      stackFrameVariables: false,
    },
    attachStacktrace: true,
    // Tracing is this package's own job (OTel on Node, the minimal tracer on the edge), not
    // Sentry's: no sampling, no sentry-trace/baggage headers added to outgoing calls (that would
    // violate "traceparent only to allowed hosts" by adding a second, unrestricted propagation
    // header).
    tracesSampleRate: 0,
    tracePropagationTargets: [],
    beforeSend: (event) => scrubEvent(event, settings, allowHeaders, resolveTrace?.(), resolveSnapshot?.()),
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb),
  };
}
