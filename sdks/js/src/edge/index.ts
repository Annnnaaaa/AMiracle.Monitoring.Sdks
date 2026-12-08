// `@annnnaaaa/monitoring/edge`: Cloudflare Workers (`withMonitoring`) and Vercel Edge
// Functions/Next.js middleware (`startEdgeMonitoring`). Settings come from the platform's own
// `env` -- a Worker has no `process.env` at module load, and env bindings only exist per-request
// (brief) -- never from a module-level `process.env` read the way node/index.ts does.

import * as Sentry from "@sentry/cloudflare";
import { anonymizeUrl } from "../core/anonymize.js";
import { resourceAttributes } from "../core/identity.js";
import { resolveSettings, type Settings } from "../core/settings.js";
import { exportLogs, exportMetrics, exportSpans } from "./exporter.js";
import { bridgeConsole, takeLogs } from "./logs.js";
import {
  buildCloudflareSentryOptions,
  buildVercelEdgeSentryOptions,
  captureVercelEdgeException,
  flushVercelEdgeSentry,
  initVercelEdgeSentry,
  SPAN_ID_TAG,
  TRACE_ID_TAG,
} from "./sentry.js";
import { createContext, currentParentSpanId, instrumentFetch, parseTraceparent, runInContext, startSpan, type TraceContext } from "./tracer.js";

export { handleWorkerTunnel, type WorkerExecutionContext, type WorkerTunnelOptions } from "../tunnel/worker.js";
/** The span the current request's handler runs in (its server span), to mark it or read its
 *  trace id: `getActiveSpan()?.setAttribute("order.kind", "pickup")`. Undefined outside a request. */
export { activeSpan as getActiveSpan, type EdgeSpanHandle } from "./tracer.js";

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

/**
 * A minimal structural stand-in for Cloudflare's own `ExportedHandler`/`ExportedHandler<Env>`:
 * the same reasoning as tunnel/worker.ts's `WorkerExecutionContext` -- this package does not
 * depend on `@cloudflare/workers-types` (and its global `Request`/`Response`/`fetch` ambient
 * declarations, which would collide with this repo's shared `DOM` lib) just to type the one
 * shape it needs.
 */
export interface ExportedHandler<E = Record<string, unknown>> {
  fetch?(request: Request, env: E, ctx: ExecutionContext): Response | Promise<Response>;
  [key: string]: unknown;
}

export interface EdgeHandle {
  /** Runs `fn` as a child span of this handle's own trace; a thrown error ends the span as an
   *  error, tags it onto the active Sentry scope, then rethrows -- `span()` observes, it never
   *  swallows the caller's own error handling. */
  span<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /** Sends this handle's own buffered spans and flushes Sentry, bounded by `exportTimeoutMs`.
   *  Safe to call more than once: a span already sent by an earlier `flush()` is not sent again. */
  flush(): Promise<void>;
}

/** This package's own export/error-reporting destinations: never themselves traced (controller
 *  ruling R10's feedback-loop fix, ported from the browser entry's `buildIgnoreUrls`) and never
 *  sent a `traceparent` (they are not "the app's own destinations"). */
function buildIgnoreHosts(settings: Settings): Set<string> {
  const hosts = new Set<string>();
  if (settings.ingestEndpoint) hosts.add(settings.ingestEndpoint.host);
  if (settings.sentryDsn) {
    try {
      hosts.add(new URL(settings.sentryDsn).host);
    } catch {
      // An invalid DSN is already dropped by resolveSettings (ingestEndpoint/sentryDsn
      // validation); nothing to add here either way.
    }
  }
  return hosts;
}

// --- startup logging (global constraints: "one startup line says why"; "a bad setting is a
// warning"), once per isolate -- the same information node/index.ts's logStartupLine gives, never
// the key. Settings are only known per-request here (no process.env at module load), so "once per
// isolate" is enforced with a flag instead of running this at module-load time the way Node does.

let workersStartupLogged = false;
let edgeStartupLogged = false;

function logStartupLine(settings: Settings, entryPoint: string, logged: () => boolean, markLogged: () => void): void {
  if (logged()) return;
  markLogged();
  for (const warning of settings.warnings) console.warn(`AMiracle.Monitoring (${entryPoint}): ${warning}`);

  const errors = !settings.enabled || !settings.sentryDsn ? "not reported (no SENTRY_DSN)" : "reported to GlitchTip";
  if (!settings.enabled) {
    console.log(`AMiracle.Monitoring (${entryPoint}) is disabled (AMIRACLE_ENABLED=false); telemetry is not exported`);
  } else if (!settings.ingestEndpoint) {
    const reason = !settings.ingestKey ? "no AMIRACLE_INGEST_KEY or AMIRACLE_INGEST_ENDPOINT" : "AMIRACLE_INGEST_ENDPOINT is not set";
    console.log(`AMiracle.Monitoring (${entryPoint}): telemetry is not exported (${reason}); exceptions are ${errors}`);
  } else {
    const auth = settings.ingestKey ? "with its ingest key" : "without a key (local endpoint)";
    console.log(
      `AMiracle.Monitoring (${entryPoint}): exporting ${settings.app}/${settings.env} release ${settings.release} to ` +
        `${settings.ingestEndpoint.toString()} ${auth}, trace sampling ${settings.traceSampleRatio}; exceptions are ${errors}`,
    );
  }
}

/**
 * Wraps a Cloudflare Worker's `ExportedHandler.fetch`: a server span for the request (continuing
 * an incoming `traceparent`, including its parent span id and sampled flag), every outgoing
 * `fetch` call traced as a child span (tracer.ts's `instrumentFetch`, backed by
 * `AsyncLocalStorage` -- requires the `nodejs_compat` compatibility flag, see `../edge.ts`'s own
 * doc comment), the export sent through `ctx.waitUntil` so it never delays the response, and a
 * thrown error tagged with the trace id and rethrown unchanged -- `@sentry/cloudflare`'s own
 * `withSentry` wrapping captures and flushes it, and the app's caller (or the runtime's own
 * uncaught-exception handling, including `ctx.passThroughOnException()`) sees exactly the outcome
 * it would have without this wrapper (global constraints: "telemetry never harms an app" -- it
 * must not change what the app's own failure looks like either). Idempotent instrumentation
 * (Review Focus 1): wrapping twice still patches `fetch` only once.
 *
 * A handler with no `fetch` method (e.g. a `scheduled`-only Worker) is returned unchanged --
 * nothing here applies to it.
 */
/** The stable semantic conventions' advice for http.server.request.duration, in seconds. */
const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];

function nowNs(): bigint {
  return BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));
}

export function withMonitoring<E extends Record<string, string | undefined>>(handler: ExportedHandler<E>): ExportedHandler<E> {
  const innerFetch = handler.fetch;
  if (!innerFetch) return handler;
  instrumentFetch();
  bridgeConsole();

  const tracedFetch = async (request: Request, env: E, ctx: ExecutionContext): Promise<Response> => {
    const settings = resolveSettings(env);
    logStartupLine(
      settings,
      "withMonitoring",
      () => workersStartupLogged,
      () => (workersStartupLogged = true),
    );
    if (!settings.enabled) return innerFetch(request, env, ctx);

    const resource = resourceAttributes(settings);
    const url = new URL(request.url);
    const continuation = parseTraceparent(request.headers.get("traceparent"));
    const traceCtx: TraceContext = createContext({
      resource,
      tracePropagation: settings.tracePropagation,
      originHost: url.host,
      ignoreHosts: buildIgnoreHosts(settings),
      continuation,
      sampleRatio: settings.traceSampleRatio,
    });

    const span = startSpan(
      traceCtx,
      `${request.method} ${url.pathname}`,
      2,
      { "http.request.method": request.method, "url.full": url.toString(), "server.address": url.host },
      continuation?.spanId, // the incoming traceparent's own span id becomes this span's parent
    );

    const startNs = nowNs();
    // The app's own waitUntil work, so logs it writes after the response still go out.
    const appWork: Promise<unknown>[] = [];
    const appCtx: ExecutionContext = {
      waitUntil: (promise) => {
        appWork.push(promise);
        ctx.waitUntil(promise);
      },
      passThroughOnException: () => ctx.passThroughOnException?.(),
    };
    const lateLogs = async (): Promise<void> => {
      for (let seen = -1; seen !== appWork.length; ) {
        seen = appWork.length;
        await Promise.allSettled([...appWork]);
      }
      await exportLogs(settings, resource, takeLogs(traceCtx));
    };
    // Spans, the request's console logs, and its http.server.request.duration, through waitUntil.
    const flushTelemetry = (status: number): void => {
      const endNs = nowNs();
      const point = {
        name: "http.server.request.duration",
        unit: "s",
        startNs,
        endNs,
        value: Number(endNs - startNs) / 1e9,
        bounds: DURATION_BUCKETS,
        attributes: {
          "http.request.method": request.method,
          "http.response.status_code": status,
          ...(status >= 500 ? { "error.type": String(status) } : {}),
        },
      };
      ctx.waitUntil(
        Promise.allSettled([
          exportSpans(settings, resource, [...traceCtx.spans]),
          exportLogs(settings, resource, takeLogs(traceCtx)),
          exportMetrics(settings, resource, [point]),
        ]),
      );
      if (appWork.length > 0) ctx.waitUntil(lateLogs().catch(() => undefined));
    };

    return runInContext(traceCtx, span.spanId, async () => {
      try {
        const response = await innerFetch(request, env, appCtx);
        span.setAttribute("http.response.status_code", response.status);
        span.end(response.status >= 500 ? 2 : 0);
        flushTelemetry(response.status);
        return response;
      } catch (error) {
        span.end(2);
        flushTelemetry(500);
        // Tag the active Sentry scope explicitly (not a direct `captureException` here):
        // `withSentry`'s own wrapping below already captures an exception that escapes this
        // handler and flushes it through `ctx.waitUntil` -- calling `captureException` here too
        // would report it twice. `contexts.trace` is set explicitly too, not left to
        // `sharedSentryOptions`'s `beforeSend`-time ambient lookup: by the time `withSentry`'s own
        // catch captures this, `span` has already ended and `runInContext`'s own dynamic extent
        // has exited, so there is nothing left for that lookup to find.
        Sentry.setTags({ [TRACE_ID_TAG]: span.traceId, [SPAN_ID_TAG]: span.spanId });
        Sentry.setContext("trace", { trace_id: span.traceId, span_id: span.spanId });
        throw error;
      }
    });
  };

  const withSpans: ExportedHandler<E> = { ...handler, fetch: tracedFetch };
  return Sentry.withSentry((env: E) => buildCloudflareSentryOptions(resolveSettings(env)), withSpans) as ExportedHandler<E>;
}

/** One `Sentry.init` per isolate (Review Focus 1's sibling case for this entry point): a second
 *  `startEdgeMonitoring` call in the same module instance -- a framework calling it once per
 *  request -- must not re-initialize the Sentry client underneath an in-flight one. */
let sentryInitialized = false;

/** Next.js `onRequestError` on the edge runtime (next/index.ts): `register()` already started
 *  Sentry here when there is a DSN. The trace comes from the request's `traceparent`. */
export async function captureEdgeRequestError(
  error: unknown,
  request: { path: string; method: string; headers: Record<string, string | string[] | undefined> },
  context: { routePath?: string; routeType?: string },
  env: Record<string, string | undefined>,
): Promise<void> {
  if (!sentryInitialized) return;
  const settings = resolveSettings(env);
  const header = request.headers["traceparent"];
  const incoming = parseTraceparent(Array.isArray(header) ? header[0] : header);
  // The caller's trace, not its span id: that span is the caller's, not this runtime's.
  await captureVercelEdgeException(error, incoming?.traceId, undefined, settings.exportTimeoutMs, {
    "http.method": request.method,
    "url.path": anonymizeUrl(request.path, { allowQuery: [] }),
    ...(context.routePath ? { "next.route": context.routePath } : {}),
    ...(context.routeType ? { "next.route_type": context.routeType } : {}),
  });
}

/**
 * The Vercel Edge Function / Next.js middleware entry point. There is no `ctx.waitUntil` here, so
 * the caller drives `span()` around its own work and calls `flush()` itself -- typically the last
 * thing middleware does before its response goes out. `env` is given explicitly (brief): unlike a
 * Worker, Vercel Edge can read `process.env` at call time, but this package's settings resolution
 * stays I/O-free (core/settings.ts) regardless, so the caller decides what "env" means on its
 * platform and hands over a plain record. The optional `request` continues its `traceparent` (if
 * any) and sets the origin host for `traceparent` propagation on outgoing calls, the same as
 * `withMonitoring` does from the Worker's own incoming `Request` (controller ruling R13).
 *
 * Each call returns a handle that owns its own `TraceContext` (review fix: a previous version
 * shared one module-level context across every call in the isolate, so two overlapping handles'
 * spans ended up mixed together, and nothing ever bounded or reset it); `flush()` exports and
 * then clears only this handle's own spans.
 */
export function startEdgeMonitoring(env: Record<string, string | undefined>, request?: Request): EdgeHandle {
  const settings = resolveSettings(env);
  logStartupLine(
    settings,
    "startEdgeMonitoring",
    () => edgeStartupLogged,
    () => (edgeStartupLogged = true),
  );

  if (!settings.enabled) {
    // Fully inert (global constraints: "AMIRACLE_ENABLED=false" turns monitoring off): no span
    // bookkeeping, no Sentry, `span()` just runs the caller's work.
    return {
      span: (_name, fn) => fn(),
      flush: () => Promise.resolve(),
    };
  }

  const resource = resourceAttributes(settings);
  const originHost = request ? new URL(request.url).host : undefined;
  const continuation = request ? parseTraceparent(request.headers.get("traceparent")) : undefined;
  const ctx = createContext({
    resource,
    tracePropagation: settings.tracePropagation,
    originHost,
    ignoreHosts: buildIgnoreHosts(settings),
    continuation,
    sampleRatio: settings.traceSampleRatio,
  });

  instrumentFetch();
  bridgeConsole();

  const sentryOptions = buildVercelEdgeSentryOptions(settings);
  if (sentryOptions && !sentryInitialized) {
    initVercelEdgeSentry(sentryOptions);
    sentryInitialized = true;
  }

  return {
    async span<T>(name: string, fn: () => Promise<T>): Promise<T> {
      // The ambient parent, scoped to THIS handle's own context: a nested `span()` call (one
      // `span()`'s `fn` calling `span()` again) correctly sees its own enclosing span as parent;
      // two concurrent top-level calls (`Promise.all([handle.span(a, ...), handle.span(b, ...)])`)
      // both read the same ambient parent before either starts its own branch, so they become
      // siblings rather than nesting (review fix -- see tracer.ts's file header).
      const parentSpanId = currentParentSpanId(ctx) ?? continuation?.spanId;
      const handle = startSpan(ctx, name, 2, {}, parentSpanId);
      try {
        const result = await runInContext(ctx, handle.spanId, fn);
        handle.end(0);
        return result;
      } catch (error) {
        handle.end(2);
        await captureVercelEdgeException(error, handle.traceId, handle.spanId, settings.exportTimeoutMs);
        throw error;
      }
    },
    async flush(): Promise<void> {
      const spans = [...ctx.spans];
      ctx.spans.length = 0; // this handle's spans only; a span already flushed is not sent again
      await Promise.allSettled([
        exportSpans(settings, resource, spans),
        exportLogs(settings, resource, takeLogs(ctx)),
        flushVercelEdgeSentry(settings.exportTimeoutMs).catch(() => undefined),
      ]);
    },
  };
}

/** Test-only: lets a test start `startEdgeMonitoring`'s Sentry init, and the startup-line
 *  once-per-isolate guards, from a clean slate within the same module instance. Not part of the
 *  public API. */
export function resetEdgeSentryForTests(): void {
  sentryInitialized = false;
  workersStartupLogged = false;
  edgeStartupLogged = false;
}
