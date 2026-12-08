// Exceptions go to GlitchTip directly -- never through the gate and its PII rules -- so
// everything that can carry personal data or secrets is scrubbed here first. The actual scrubbing
// (SAFE_HEADERS, request/exception/tag/breadcrumb rules, the options skeleton) lives in
// core/sentry-scrub.ts, shared with node/sentry.ts (review fix: ~80 lines of this file used to be
// a verbatim copy of node/sentry.ts's own). This file supplies only what is genuinely different
// per edge target: which Sentry SDK to call, and how to resolve "the active trace right now" from
// this package's own tracer.ts (there is no OTel active-span registry on the edge).
//
// Two official Sentry SDKs, one per edge target, not one SDK pressed into both shapes:
//   - Cloudflare Workers (`withMonitoring`, index.ts): `@sentry/cloudflare`'s `withSentry`. Its
//     client only runs correctly when its own request-scoped `withSentry`/`AsyncLocalStorage`
//     wrapping owns the call -- it deliberately does not export a bare `init()` -- so this file
//     hands it an *options object* (`buildCloudflareSentryOptions`) for `withSentry` to use, never
//     constructing a client itself. Proven to run, unmodified, under Miniflare/workerd by this
//     task's own tests (see the task report).
//   - Vercel Edge Functions / Next.js middleware (`startEdgeMonitoring`, index.ts): that entry
//     point's own signature is just `(env, request?) => EdgeHandle` -- no handler to wrap -- so
//     there is nothing for a `withSentry`-shaped wrapper to wrap. `@sentry/vercel-edge` is built
//     for exactly this shape instead: a plain `init()`/`captureException()`/`flush()` top-level
//     API, the same one node/sentry.ts already uses for Node.

import type { CloudflareOptions } from "@sentry/cloudflare";
import * as SentryVercelEdge from "@sentry/vercel-edge";
import type { VercelEdgeOptions } from "@sentry/vercel-edge";
import { SAFE_HEADERS, sharedSentryOptions, TRACE_ID_TAG, SPAN_ID_TAG } from "../core/sentry-scrub.js";
import type { Settings } from "../core/settings.js";
import { activeSpanId } from "./tracer.js";

export { SAFE_HEADERS, TRACE_ID_TAG, SPAN_ID_TAG } from "../core/sentry-scrub.js";
export { scrubRequest } from "../core/sentry-scrub.js";

/** This package's own tracer (tracer.ts) is the only "active span" registry on the edge -- there
 *  is no OTel API/active-span concept the way node/sentry.ts has. Reads the ambient
 *  `AsyncLocalStorage` store (`undefined` when none is active), which is exactly right for a
 *  `beforeSend` hook: it runs synchronously inside whatever call stack captured the event, which
 *  is itself inside the active context. */
function resolveActiveEdgeTrace(): { traceId: string; spanId: string } | undefined {
  return activeSpanId();
}

/** `undefined` when there is no DSN: exceptions are independent of the ingest key (.NET parity;
 *  global constraints: "inert without configuration"). Returned from the `optionsCallback` passed
 *  to `@sentry/cloudflare`'s `withSentry` -- it treats an `undefined` return as "do not
 *  initialize Sentry for this invocation", which is exactly this package's no-DSN behaviour. */
export function buildCloudflareSentryOptions(settings: Settings, allowHeaders: ReadonlySet<string> = SAFE_HEADERS): CloudflareOptions | undefined {
  if (!settings.enabled || !settings.sentryDsn) return undefined;
  return {
    ...sharedSentryOptions(settings, allowHeaders, resolveActiveEdgeTrace),
    dsn: settings.sentryDsn,
    // No OTel tracer provider: this package never registers one of its own either (tracer.ts's
    // comment), so there is nothing for Sentry's compatibility tracer to coexist with, and
    // leaving it off avoids pulling in @sentry/opentelemetry's own AsyncLocalStorage-based
    // context management for work this package does not ask it to do.
    enableOpenTelemetrySetup: false,
  } as CloudflareOptions;
}

/** Same no-DSN behaviour as `buildCloudflareSentryOptions`, for `@sentry/vercel-edge`'s `init`. */
export function buildVercelEdgeSentryOptions(settings: Settings, allowHeaders: ReadonlySet<string> = SAFE_HEADERS): VercelEdgeOptions | undefined {
  if (!settings.enabled || !settings.sentryDsn) return undefined;
  return { ...sharedSentryOptions(settings, allowHeaders, resolveActiveEdgeTrace), dsn: settings.sentryDsn };
}

/** `startEdgeMonitoring`'s capture path: `@sentry/vercel-edge`'s plain top-level API (this entry
 *  point has no handler for a `withSentry`-shaped wrapper to wrap -- see the file header). Tags
 *  the active trace onto the event explicitly too (belt-and-suspenders alongside the
 *  `beforeSend`-time `resolveActiveEdgeTrace` lookup above, since by the time `captureException`
 *  runs the span that failed has usually already been ended and popped off the context's own
 *  stack), then flushes, bounded by `timeoutMs`. Never throws (global constraints). */
export async function captureVercelEdgeException(
  error: unknown,
  traceId: string | undefined,
  spanId: string | undefined,
  timeoutMs: number,
  tags: Record<string, string> = {},
): Promise<void> {
  try {
    SentryVercelEdge.captureException(error, {
      tags: { ...tags, ...(traceId ? { [TRACE_ID_TAG]: traceId } : {}), ...(spanId ? { [SPAN_ID_TAG]: spanId } : {}) },
      ...(traceId && spanId ? { contexts: { trace: { trace_id: traceId, span_id: spanId } } } : {}),
    });
    await SentryVercelEdge.flush(timeoutMs);
  } catch {
    // Telemetry never throws into the app (global constraints).
  }
}

export { init as initVercelEdgeSentry, flush as flushVercelEdgeSentry } from "@sentry/vercel-edge";
