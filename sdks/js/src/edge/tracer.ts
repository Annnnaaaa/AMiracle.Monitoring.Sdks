// A tracer for Workers/edge runtimes, with per-request (and per-span) context isolation via
// Node's `AsyncLocalStorage` (controller ruling R14, replacing R12).
//
// R14: a plain static `import { AsyncLocalStorage } from "node:async_hooks"`, not a dynamic or
// computed specifier. An earlier version of this file tried to avoid the literal substring
// "node:" (for R5's bundle-contents check) by probing for a bare `globalThis.AsyncLocalStorage`
// first and falling back to a specifier built from `["node", "async_hooks"].join(":")` at
// runtime. Both parts of that were wrong: workerd exposes no global `AsyncLocalStorage` under any
// compatibility flag (verified directly -- `typeof globalThis.AsyncLocalStorage` is `"undefined"`
// even with `nodejs_compat`/`nodejs_als`), and the computed specifier gives webpack "Critical
// dependency: the request of a dependency is an expression" in every Next.js build (verified),
// can never resolve there, and Miniflare's own `script` mode refuses to resolve a non-literal
// `import()` specifier at all. None of that avoidance bought anything real: `@sentry/cloudflare`
// (which `withMonitoring`, index.ts, always wraps a handler with) already statically imports
// `node:async_hooks` itself, so a Worker using this package cannot boot without Cloudflare's
// `nodejs_compat` compatibility flag regardless of what this file does. Vercel Edge Functions and
// Next.js middleware both support this import directly, no flag needed.
//
// Workers: add `compatibility_flags = ["nodejs_compat"]` to `wrangler.toml` (or the equivalent in
// `wrangler.jsonc`) for `withMonitoring` to run at all -- see `../edge.ts`'s own doc comment.
//
// Parent tracking is NOT a mutable stack on the context (review fix): one shared stack across
// concurrent async work within a single request mis-parents it -- `await Promise.all([fetch(a),
// fetch(b)])` would file `b` as a child of `a` instead of both being the server span's children,
// and two concurrent `EdgeHandle.span()` calls would nest instead of sitting side by side.
// Instead, the *parent span id* for whatever runs "in this scope" travels through
// `AsyncLocalStorage` itself, in the store alongside the `TraceContext`: `runInContext` starts a
// new branch with a given parent id, and that branch -- including every concurrent async
// continuation spawned from within it -- shares that one parent id until a nested `runInContext`
// starts a further branch. An outgoing `fetch` is always a leaf: it reads the ambient parent to
// become its own span's parent, but never starts a new branch of its own (there is nothing this
// tracer parents to a `fetch` span).

import { AsyncLocalStorage } from "node:async_hooks";
import { type SpanRecord } from "../core/otlp-json.js";

export type SpanKind = 1 | 2 | 3; // internal | server | client
export type SpanStatus = 0 | 1 | 2; // unset | ok | error

export interface EdgeSpanHandle {
  readonly traceId: string;
  readonly spanId: string;
  setAttribute(key: string, value: string | number | boolean): void;
  /** Idempotent: a second call is a no-op, so a `finally` can end a span unconditionally
   *  alongside an explicit success/error `end()` without double-recording it. */
  end(status?: SpanStatus): void;
}

/** Bounded per spec A7 ("exporters are asynchronous, with bounded buffers that drop new data when
 *  full"): a handle that is never flushed (or a request that creates far more spans than any real
 *  caller here does) must not grow this without limit. New spans are dropped once the buffer is
 *  full, not the oldest ones -- so a flush always sees the request's *earliest* spans (the server
 *  span among them), which matters more than a late one. */
export const DEFAULT_MAX_BUFFERED_SPANS = 512;

export interface TraceContext {
  readonly resource: Record<string, string>;
  readonly spans: SpanRecord[];
  /** Hosts `traceparent` may be sent to besides the request's own origin (global constraints:
   *  "traceparent only to the app's own origin and the listed hosts"). */
  readonly tracePropagation: string[];
  readonly originHost: string | undefined;
  /** This package's own export/error-reporting destinations: never themselves turned into a
   *  traced "fetch" span (the same feedback-loop fix as the browser entry's `buildIgnoreUrls`,
   *  controller ruling R10) and never sent a `traceparent` (they are not "the app's own
   *  destinations" the global constraints mean to cover). */
  readonly ignoreHosts: ReadonlySet<string>;
  readonly traceId: string;
  /** Parent-based sampling decision for this entire trace (OTel's `ParentBased` shape): decided
   *  once, from an incoming `traceparent`'s own flag when continuing a trace, or by
   *  `traceSampleRatio` against the trace id when starting a new one -- never re-decided per
   *  span. An unsampled trace records no spans and propagates `traceparent`'s sampled flag as
   *  `00`. */
  readonly sampled: boolean;
  readonly maxSpans: number;
  droppedSpanCount: number;
}

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

export { parseTraceparent } from "../core/traceparent.js";

export function buildTraceparent(traceId: string, spanId: string, sampled: boolean): string {
  return `00-${traceId}-${spanId}-${sampled ? "01" : "00"}`;
}

/** Parent-based ratio sampling (deterministic per trace id, like `@opentelemetry/core`'s
 *  `TraceIdRatioBasedSampler`): the low 32 bits of the trace id map onto [0, 1) and are compared
 *  against `ratio`, so the same trace id always samples the same way regardless of which span
 *  asks. `ratio <= 0`/`>= 1` short-circuit exactly, without the float comparison. */
export function isSampledByRatio(traceId: string, ratio: number): boolean {
  if (ratio >= 1) return true;
  if (ratio <= 0) return false;
  const low32Hex = traceId.slice(-8);
  const value = parseInt(low32Hex, 16) / 0x100000000;
  return value < ratio;
}

/** Nanoseconds since the Unix epoch, to the precision `performance.now()`/`timeOrigin` give in
 *  this runtime (sub-millisecond in workerd; millisecond-rounded in plain Node under Vitest). */
function nowNs(): bigint {
  return BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));
}

export interface CreateContextOptions {
  resource: Record<string, string>;
  tracePropagation: string[];
  originHost?: string;
  ignoreHosts?: ReadonlySet<string>;
  /** An incoming `traceparent`, when continuing a trace -- its own sampled flag is respected
   *  rather than re-applying `sampleRatio` (parent-based sampling). */
  continuation?: { traceId: string; spanId: string; sampled: boolean };
  sampleRatio: number;
  maxSpans?: number;
}

/** Builds a fresh, request-owned `TraceContext` -- never a shared/global one. Callers thread the
 *  returned object through `startSpan`/`runInContext`/`flush` themselves. */
export function createContext(opts: CreateContextOptions): TraceContext {
  const traceId = opts.continuation?.traceId ?? randomHex(16);
  const sampled = opts.continuation ? opts.continuation.sampled : isSampledByRatio(traceId, opts.sampleRatio);
  return {
    resource: opts.resource,
    spans: [],
    tracePropagation: opts.tracePropagation,
    originHost: opts.originHost,
    ignoreHosts: opts.ignoreHosts ?? new Set(),
    traceId,
    sampled,
    maxSpans: opts.maxSpans ?? DEFAULT_MAX_BUFFERED_SPANS,
    droppedSpanCount: 0,
  };
}

/**
 * Starts a span with `parentSpanId` as its parent (or no parent, for the very first span of a
 * fresh trace with no continuation) -- the caller decides the parent explicitly, rather than this
 * function reading any ambient/shared state (review fix: see file header). Returns a handle whose
 * `end()` must be called exactly once. An unsampled trace (`ctx.sampled === false`) still returns
 * a normal handle (ids included, so a continued child span further downstream is consistent) but
 * records nothing on `end()`; a full buffer (`ctx.maxSpans`) drops the new span and counts it,
 * never evicting an earlier one (spec A7: bounded, drop new data when full).
 */
export function startSpan(
  ctx: TraceContext,
  name: string,
  kind: SpanKind,
  attributes: Record<string, string | number | boolean> = {},
  parentSpanId?: string,
): EdgeSpanHandle {
  const spanId = randomHex(8);
  const startNs = nowNs();
  const attrs: Record<string, string | number | boolean> = { ...attributes };

  let ended = false;
  const handle: EdgeSpanHandle = {
    traceId: ctx.traceId,
    spanId,
    setAttribute(key, value) {
      attrs[key] = value;
    },
    end(status: SpanStatus = 0) {
      if (ended) return;
      ended = true;
      if (!ctx.sampled) return;
      if (ctx.spans.length >= ctx.maxSpans) {
        ctx.droppedSpanCount++;
        return;
      }
      const record: SpanRecord = {
        traceId: ctx.traceId,
        spanId,
        ...(parentSpanId ? { parentSpanId } : {}),
        name,
        kind,
        startNs,
        endNs: nowNs(),
        status,
        attributes: attrs,
      };
      ctx.spans.push(record);
    },
  };
  let byId = handles.get(ctx);
  if (!byId) handles.set(ctx, (byId = new Map()));
  byId.set(spanId, handle);
  return handle;
}

/** Every span handle of a request, by id, for {@link activeSpan}; gone with the request's context. */
const handles = new WeakMap<TraceContext, Map<string, EdgeSpanHandle>>();

/** The span new work in the current scope belongs to (a request's server span inside its handler),
 *  so app code can mark it; `undefined` outside a monitored request. */
export function activeSpan(): EdgeSpanHandle | undefined {
  const store = als.getStore();
  return store?.parentSpanId ? handles.get(store.ctx)?.get(store.parentSpanId) : undefined;
}

// --- AsyncLocalStorage-backed ambient context --------------------------------------------------

interface Store {
  readonly ctx: TraceContext;
  /** The span id new work "in this scope" should parent to; `undefined` at the root of a fresh
   *  trace with no continuation. Not a stack -- see the file header for why. */
  readonly parentSpanId: string | undefined;
}

const als = new AsyncLocalStorage<Store>();

/** Runs `fn` with `(ctx, parentSpanId)` as the ambient scope for its entire dynamic extent --
 *  including every concurrent async continuation spawned from within it (e.g. both branches of a
 *  `Promise.all`), which is exactly what makes two such branches siblings rather than one nesting
 *  under the other. A nested `runInContext` call (from code already running inside an outer one)
 *  starts its own further-nested branch, scoped only to itself. */
export function runInContext<T>(ctx: TraceContext, parentSpanId: string | undefined, fn: () => Promise<T>): Promise<T> {
  return als.run({ ctx, parentSpanId }, fn);
}

/** The ambient `TraceContext`, when one is active; `undefined` otherwise. */
export function currentContext(): TraceContext | undefined {
  return als.getStore()?.ctx;
}

/** The ambient parent span id for new work started right now, scoped to `ctx` specifically: a
 *  store that belongs to a *different* context (nested-by-mistake calls across two unrelated
 *  `TraceContext`s, e.g. two different `EdgeHandle`s) is not trusted as this context's own
 *  ambient parent. `undefined` both when there is no store and when the store belongs to another
 *  context. */
export function currentParentSpanId(ctx: TraceContext): string | undefined {
  const store = als.getStore();
  return store && store.ctx === ctx ? store.parentSpanId : undefined;
}

/** The innermost active span's ids, for Sentry's `contexts.trace` (edge/sentry.ts) -- reads
 *  whatever `AsyncLocalStorage` store is ambient right now, regardless of which `TraceContext` it
 *  belongs to (a `beforeSend` hook has no context of its own to compare against). */
export function activeSpanId(): { traceId: string; spanId: string } | undefined {
  const store = als.getStore();
  return store?.parentSpanId ? { traceId: store.ctx.traceId, spanId: store.parentSpanId } : undefined;
}

let patchedFetch: typeof fetch | undefined;
let originalFetch: typeof fetch | undefined;

/**
 * Wraps `globalThis.fetch` so that, while an ambient request context is active, an outgoing call
 * becomes a client span -- always a leaf, parented to whatever the ambient scope's parent span id
 * is, never itself starting a new scope -- and `traceparent` is attached only to the request's own
 * origin or a host in `tracePropagation` (global constraints: never to third parties), with the
 * trace's own sampled flag. Outside any active context, every call passes straight through,
 * unmodified and untraced.
 *
 * Idempotent, like `startMonitoring`/`initMonitoring` elsewhere in this package (Review Focus 1):
 * a module already wrapped once is left alone, so two `withMonitoring()` calls in the same module
 * graph do not double-wrap and do not produce two client spans per outgoing call.
 */
export function instrumentFetch(): void {
  if (patchedFetch) return;
  originalFetch = globalThis.fetch;
  const original = originalFetch;

  patchedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const store = als.getStore();
    if (!store) return original(input, init);
    const ctx = store.ctx;

    let url: URL;
    try {
      url = new URL(input instanceof Request ? input.url : input.toString());
    } catch {
      return original(input, init);
    }

    if (ctx.ignoreHosts.has(url.host)) return original(input, init);

    const span = startSpan(ctx, "fetch", 3, { "server.address": url.host, "url.full": url.toString() }, store.parentSpanId);
    try {
      const allowed = url.host === ctx.originHost || ctx.tracePropagation.includes(url.host);
      let finalInit = init;
      if (allowed) {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        headers.set("traceparent", buildTraceparent(span.traceId, span.spanId, ctx.sampled));
        finalInit = { ...init, headers };
      }
      const response = await original(input, finalInit);
      span.setAttribute("http.response.status_code", response.status);
      span.end(response.status >= 500 ? 2 : 0);
      return response;
    } catch (error) {
      span.end(2);
      throw error;
    }
  };

  globalThis.fetch = patchedFetch;
}

/** Test-only: undoes `instrumentFetch` so a test file's own `afterEach` can restore a clean
 *  `globalThis.fetch` between cases. Not part of the public API. */
export function resetFetchInstrumentationForTests(): void {
  if (originalFetch) globalThis.fetch = originalFetch;
  patchedFetch = undefined;
  originalFetch = undefined;
}
