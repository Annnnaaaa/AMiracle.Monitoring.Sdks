// The OpenTelemetry web SDK: a WebTracerProvider with document-load, fetch and XHR
// instrumentation, our own exporter (core/otlp-json's `encodeTraces` + transport.ts), and
// `traceparent` restricted to the app's own origin and `tracePropagation` (global constraints:
// "traceparent only to the app's own origin and the listed hosts, never to third parties"). This
// whole module -- and everything it imports from `@opentelemetry/sdk-trace-web` and the
// instrumentation packages -- is reached only through `index.ts`'s dynamic `import()` when
// `traces` is enabled (bundle budget, brief Step 3/4): nothing here is imported statically by any
// other browser module.

import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { DocumentLoadInstrumentation } from "@opentelemetry/instrumentation-document-load";
import { FetchInstrumentation } from "@opentelemetry/instrumentation-fetch";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { XMLHttpRequestInstrumentation } from "@opentelemetry/instrumentation-xml-http-request";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  TraceIdRatioBasedSampler,
  WebTracerProvider,
  type ReadableSpan,
  type Span,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-web";
import type { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { encodeTraces, type SpanRecord } from "../core/otlp-json.js";
import { sendFinal } from "./transport.js";
import { send } from "./transport.js";

export interface TracesConfig {
  resource: Record<string, string>;
  transport: "tunnel" | "direct";
  tunnel: string;
  ingestUrl?: string;
  publicKey?: string;
  traceSampleRatio: number;
  tracePropagation: string[];
  /** Applied to every URL-valued span attribute before export (review fix: span URLs must never
   *  leave the browser unanonymized, same as every other signal). */
  anonymize: (url: string) => string;
  /** URL prefixes/patterns this app's own telemetry goes to -- the tunnel path, and in direct
   *  mode the ingest/Umami/GlitchTip endpoints -- so `FetchInstrumentation`/
   *  `XMLHttpRequestInstrumentation` never trace (and re-export) this package's own export
   *  calls (controller ruling R10: a feedback loop that would also eat the tunnel's rate limit). */
  ignoreUrls: Array<string | RegExp>;
}

export interface TracesHandle {
  /** Forces the current span batch out now, ahead of `BatchSpanProcessor`'s own
   *  `scheduledDelayMillis` (default 5 s). Used by tests; also available for a caller that wants
   *  to flush before, say, a known synchronous navigation `BatchSpanProcessor`'s own
   *  visibilitychange/pagehide auto-flush would not otherwise catch in time. */
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  /** Spans dropped because the hide-time budget (or a single span over it) left no room. */
  droppedAtHide(): number;
}

/** Undefined when there is nothing (safe) to send to: direct mode with no ingest endpoint
 *  (global constraints: inert without configuration), or direct mode with an endpoint but no
 *  `publicKey` -- sending unauthenticated would either be rejected by the gate or, worse, accepted
 *  as anonymous traffic the gate was never meant to allow (controller ruling R11: never send
 *  unauthenticated). `index.ts` already checks this before even importing this module (and warns
 *  there, once, naming the missing option); the check is repeated here defensively in case
 *  `startTraces` is ever called directly. Tunnel mode always has somewhere to send (the tunnel
 *  itself owns the credential). */
export function startTraces(config: TracesConfig): TracesHandle | undefined {
  if (config.transport === "direct" && (!config.ingestUrl || !config.publicKey)) return undefined;

  const resource = resourceFromAttributes(config.resource);
  const sampler = new TraceIdRatioBasedSampler(config.traceSampleRatio);
  // Created first, so its visibilitychange listener runs before the batch processor's own flush.
  const episode = new HideEpisode();
  const exporter = new TunnelSpanExporter(config, episode);
  // Before the BatchSpanProcessor exists, so this hide listener runs ahead of its own flush.
  const openSpans = new OpenSpans(() => spanProcessor.forceFlush(), episode);
  // disableAutoFlushOnDocumentHide defaults to false: BatchSpanProcessor itself listens for
  // 'visibilitychange'/'pagehide' and force-flushes (Review Focus 4), which is why the exporter
  // below picks sendBeacon over fetch once the page is on its way out.
  // 64 spans per batch, not the default 512: a batch of document-load resource spans can run past
  // the ~64 KB a beacon or keepalive request may carry (review I3); the exporter also splits by bytes.
  const spanProcessor = new BatchSpanProcessor(exporter, { maxExportBatchSize: 64 });

  const provider = new WebTracerProvider({ resource, sampler, spanProcessors: [openSpans, spanProcessor] });
  provider.register();

  const propagateTraceHeaderCorsUrls = buildCorsUrlPatterns(config.tracePropagation);
  // Controller ruling R10: without an ignore list, FetchInstrumentation/XMLHttpRequestInstrumentation
  // trace this package's OWN export calls -- a feedback loop (each export creates a span that gets
  // exported again) that also silently eats the tunnel's ~30/min-per-visitor budget.
  const ignoreUrls = config.ignoreUrls;
  registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [
      new DocumentLoadInstrumentation(),
      new FetchInstrumentation({ propagateTraceHeaderCorsUrls, ignoreUrls }),
      new XMLHttpRequestInstrumentation({ propagateTraceHeaderCorsUrls, ignoreUrls }),
    ],
  });

  return {
    async flush() {
      await provider.forceFlush().catch(() => undefined);
    },
    droppedAtHide: () => episode.dropped,
    async shutdown() {
      openSpans.shutdown();
      episode.dispose();
      await provider.shutdown().catch(() => undefined);
    },
  };
}

/** Spans `OpenSpans` ended at pagehide (the click's own request): sent first at hide time. */
const endedAtHide = new WeakSet<object>();

/** OTel API `SpanKind.CLIENT`: the fetch/XHR spans, the click's request among them. */
const CLIENT_KIND = 2;

/** What one beacon/keepalive request may carry is about 64 KB; stay under it (review I3). */
export const MAX_PAYLOAD_BYTES = 60 * 1024;

/** All the bytes a browser lets beacons and keepalive requests carry in flight, together, is about
 *  64 KB; everything after that is refused (the keepalive-fetch fallback too). One budget for the
 *  whole hide episode, shared by every drain in it (review I3). */
const HIDE_BUDGET_BYTES = MAX_PAYLOAD_BYTES;
/** Of that, what document-load/resource spans may use, so the click's own spans, which end later
 *  (at pagehide), still find room after an earlier visibilitychange flush. */
const HIDE_LOW_PRIORITY_BYTES = 40 * 1024;

/** How long after the first hide signal a hidden tab still counts as "on its way out". A merely
 *  hidden tab (a tab switch) can stay hidden for hours and keeps exporting on schedule; only the
 *  unload burst is budgeted. */
const HIDE_WINDOW_MS = 10_000;

/** One unload burst: from a hide signal (visibilitychange to hidden, or pagehide even while the
 *  page still reads "visible", as in a navigation) until the page is shown again or
 *  {@link HIDE_WINDOW_MS} pass without a pagehide. A pagehide always (re)starts a budgeted
 *  episode, or continues the one still inside its window. */
class HideEpisode {
  private phase: "idle" | "budgeted" | "expired" = "idle";
  private startedAt = 0;
  private pagehideSeen = false;
  budgetLeft = HIDE_BUDGET_BYTES;
  lowPriorityLeft = HIDE_LOW_PRIORITY_BYTES;
  dropped = 0;
  private readonly onVisibility = (): void => {
    if (document.visibilityState === "hidden") this.signal(false);
    else this.end();
  };
  private readonly end = (): void => {
    this.phase = "idle";
  };

  constructor() {
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onVisibility);
    if (typeof window !== "undefined") window.addEventListener("pageshow", this.end);
  }

  /** True while exports are to be budgeted; expires an episode whose window passed with no pagehide. */
  budgeted(): boolean {
    if (this.phase === "budgeted" && !this.pagehideSeen && Date.now() - this.startedAt > HIDE_WINDOW_MS) this.phase = "expired";
    return this.phase === "budgeted";
  }

  /** A tab hidden long ago, whose scheduled exports go the normal way again. */
  get expired(): boolean {
    return this.phase === "expired";
  }

  signal(isPagehide: boolean): void {
    const wasBudgeted = this.budgeted();
    if (!wasBudgeted) {
      this.phase = "budgeted";
      this.startedAt = Date.now();
      this.pagehideSeen = false;
      this.budgetLeft = HIDE_BUDGET_BYTES;
      this.lowPriorityLeft = HIDE_LOW_PRIORITY_BYTES;
    }
    if (isPagehide) this.pagehideSeen = true;
  }

  dispose(): void {
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onVisibility);
    if (typeof window !== "undefined") window.removeEventListener("pageshow", this.end);
  }
}

/**
 * Ends the spans still open when the page is unloaded (pagehide), so they go out with the last
 * batch (Review Focus 4). Not on a merely hidden tab: a tab switch would cut in-flight requests
 * short; there the batch processor flushes what has ended. The fetch instrumentation ends a request's span 300 ms after the
 * response, to collect its resource timing: a visitor who clicks and leaves within that time
 * would otherwise take the span with them. Its later end() is a no-op. Then flushes itself rather
 * than rely on the batch processor's own hide listener, which only its browser build has.
 */
class OpenSpans implements SpanProcessor {
  private readonly open = new Set<Span>();
  private readonly onHide = (): void => {
    this.episode.signal(true);
    for (const span of [...this.open]) {
      endedAtHide.add(span);
      span.end();
    }
    void this.flush().catch(() => undefined);
  };

  constructor(
    private readonly flush: () => Promise<void>,
    private readonly episode: HideEpisode,
  ) {
    if (typeof window === "undefined") return;
    window.addEventListener("pagehide", this.onHide);
  }

  onStart(span: Span): void {
    this.open.add(span);
  }

  onEnd(span: ReadableSpan): void {
    this.open.delete(span as Span);
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.onHide);
    }
    this.open.clear();
    return Promise.resolve();
  }
}

/** One RegExp per allowed host (global constraints: "traceparent only to ... the listed hosts").
 *  `FetchInstrumentation`/`XMLHttpRequestInstrumentation` already carry the same-origin case
 *  themselves (they inject unconditionally when the request's origin matches `location.origin`,
 *  regardless of this list -- see `@opentelemetry/web-common`'s `shouldPropagateTraceHeaders`),
 *  so this list only ever needs to cover the cross-origin hosts this app explicitly trusts. */
function buildCorsUrlPatterns(hosts: string[]): RegExp[] {
  return hosts.map((host) => new RegExp(`^https?://${escapeRegExp(host)}(?::\\d+)?/`));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Converts OTel's API `SpanKind` (INTERNAL=0, SERVER=1, CLIENT=2, ...) to the OTLP wire's
 *  `SpanKind` (unspecified=0, INTERNAL=1, SERVER=2, CLIENT=3, ...) that `SpanRecord` expects
 *  (core/otlp-json.ts) -- a plain +1, restricted to the three kinds the browser instrumentations
 *  actually emit (fetch/XHR spans are CLIENT, document-load spans are INTERNAL). */
function mapKind(kind: SpanKind): 1 | 2 | 3 {
  const wire = kind + 1;
  return wire === 1 || wire === 2 || wire === 3 ? wire : 1;
}

function mapStatus(code: SpanStatusCode): 0 | 1 | 2 {
  return code === 0 || code === 1 || code === 2 ? (code as 0 | 1 | 2) : 0;
}

/** Every attribute key the pinned instrumentations (fetch, XHR, document-load) ever put a URL
 *  in: `url.full` (all three -- fetch/XHR requests, and document-load's root/resource spans,
 *  which read it off `location.href`/`PerformanceResourceTiming.name`); `http.url`, `url.path`,
 *  `url.query` are not emitted by the pinned versions but are kept here defensively in case a
 *  future instrumentation update (or a different semconv mode) emits them instead. */
const URL_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set(["url.full", "http.url", "url.path", "url.query", "resource.name"]);

/** Keeps only the attribute value shapes `SpanRecord` accepts, anonymizing every URL-valued
 *  attribute first (review fix: span URLs must never leave the browser unanonymized, same as
 *  every other signal) -- an array (OTel attributes may be arrays of primitives) is
 *  JSON-stringified rather than dropped, since instrumentation-fetch's own attributes are all
 *  scalars in practice and dropping silently would be a worse surprise. */
function sanitizeAttributes(attributes: Record<string, unknown>, anonymize: (url: string) => string): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === "string") {
      out[key] = URL_ATTRIBUTE_KEYS.has(key) ? anonymize(value) : value;
    } else if (typeof value === "number" || typeof value === "boolean") {
      out[key] = value;
    } else if (value !== undefined) {
      out[key] = JSON.stringify(value);
    }
  }
  return out;
}

function hrTimeToNanos(hrTime: readonly [number, number]): bigint {
  return BigInt(hrTime[0]) * 1_000_000_000n + BigInt(hrTime[1]);
}

/** The pinned instrumentations use fixed span names ("documentLoad", "GET", ...), never the URL
 *  itself, but a span name is anonymized anyway if it happens to look like one (starts with a
 *  scheme or a path) -- defensive, since nothing here controls what a future instrumentation
 *  version (or a custom one) decides to name a span. */
function anonymizeNameIfUrlLike(name: string, anonymize: (url: string) => string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(name) || name.startsWith("/") ? anonymize(name) : name;
}

/** Exported for tests: `DocumentLoadInstrumentation`'s own spans (verified by reading its
 *  source -- it only ever sets `url.full`, the same attribute key fetch/XHR use) are not
 *  reliably triggerable in happy-dom (no real Navigation/Resource Timing entries), so the
 *  document-load half of the URL-anonymization fix is tested by constructing a span shaped the
 *  way that instrumentation actually produces one and calling this directly. */
export function toSpanRecord(span: ReadableSpan, anonymize: (url: string) => string): SpanRecord {
  const ctx = span.spanContext();
  return {
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    parentSpanId: span.parentSpanContext?.spanId,
    name: anonymizeNameIfUrlLike(span.name, anonymize),
    kind: mapKind(span.kind),
    startNs: hrTimeToNanos(span.startTime),
    endNs: hrTimeToNanos(span.endTime),
    status: mapStatus(span.status.code),
    attributes: sanitizeAttributes(span.attributes, anonymize),
  };
}

/** Sends batches our encoder produces over `fetch`/`sendBeacon` (transport.ts), never to the
 *  OpenTelemetry Collector's own OTLP exporters -- those pull in Node-only or much larger
 *  browser bundles this package does not need, since the tunnel/ingest endpoint already accepts
 *  the same OTLP/JSON body shape `encodeTraces` produces. */
class TunnelSpanExporter implements SpanExporter {
  private readonly url: string | undefined;
  private readonly headers: Record<string, string>;

  constructor(
    private readonly config: TracesConfig,
    private readonly episode: HideEpisode,
  ) {
    if (config.transport === "tunnel") {
      this.url = `${config.tunnel}/t`;
      this.headers = {};
    } else {
      this.url = config.ingestUrl ? `${config.ingestUrl.replace(/\/+$/, "")}/v1/traces` : undefined;
      this.headers = config.publicKey ? { authorization: `Bearer ${config.publicKey}` } : {};
    }
  }

  private pending: ReadableSpan[] = [];
  private drainScheduled = false;

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    try {
      if (!this.url) {
        resultCallback({ code: ExportResultCode.SUCCESS }); // inert without configuration
        return;
      }
      if (this.episode.budgeted() || (!this.episode.expired && isPageHiding())) {
        this.episode.signal(false);
        // A forced flush calls export() once per 64-span batch, in the same tick. Collect them and
        // send once, so the spans ended at pagehide can go FIRST and no payload exceeds the budget.
        this.pending.push(...spans);
        if (!this.drainScheduled) {
          this.drainScheduled = true;
          queueMicrotask(() => this.drain());
        }
      } else {
        this.sendChunks(spans, false);
      }
      resultCallback({ code: ExportResultCode.SUCCESS });
    } catch (error) {
      resultCallback({ code: ExportResultCode.FAILED, error: error instanceof Error ? error : undefined });
    }
  }

  private drain(): void {
    this.drainScheduled = false;
    const spans = this.pending;
    this.pending = [];
    try {
      const urgent = spans.filter((s) => endedAtHide.has(s) || s.kind === CLIENT_KIND);
      const rest = spans.filter((s) => !endedAtHide.has(s) && s.kind !== CLIENT_KIND);
      this.sendWithinBudget(urgent, false);
      this.sendWithinBudget(rest, true);
    } catch {
      // Telemetry never throws into the app.
    }
  }

  /** Sends as many of `spans` (in order) as the hide episode's remaining byte budget allows, in
   *  payloads of at most {@link MAX_PAYLOAD_BYTES}; the rest is dropped and counted. */
  private sendWithinBudget(spans: ReadableSpan[], lowPriority: boolean): void {
    if (spans.length === 0) return;
    const ep = this.episode;
    const resource = this.config.resource;
    // A payload is overhead + the spans' own text + one comma between them, exactly, so each span
    // is encoded once, lazily, and sizes add up without re-encoding.
    const overhead = utf8Length(encodeTraces(resource, []));
    const batch: SpanRecord[] = [];
    let total = overhead;
    let misses = 0;
    const flush = (): void => {
      if (batch.length === 0) return;
      ep.budgetLeft -= total;
      if (lowPriority) ep.lowPriorityLeft -= total;
      sendFinal(this.url!, encodeTraces(resource, batch), this.headers);
      batch.length = 0;
      total = overhead;
    };
    const cap = (): number => Math.min(MAX_PAYLOAD_BYTES, ep.budgetLeft, lowPriority ? ep.lowPriorityLeft : Infinity);

    for (let i = 0; i < spans.length; i++) {
      const record = toSpanRecord(spans[i]!, this.config.anonymize);
      const size = utf8Length(encodeTraces(resource, [record])) - overhead;
      if (total + size + (batch.length > 0 ? 1 : 0) > cap()) {
        flush(); // what is collected goes out; then see whether this span fits what is left
        if (overhead + size > cap()) {
          ep.dropped++;
          // Several in a row too big for what is left: the budget is spent. Drop the rest at once,
          // unencoded (no per-span work on a 2048-span queue).
          if (++misses >= 8) {
            ep.dropped += spans.length - i - 1;
            return;
          }
          continue;
        }
      }
      misses = 0;
      total += size + (batch.length > 0 ? 1 : 0);
      batch.push(record);
    }
    flush();
  }

  /** Encodes `spans` into as few payloads as fit {@link MAX_PAYLOAD_BYTES}, in order. */
  private sendChunks(spans: ReadableSpan[], final: boolean): void {
    if (spans.length === 0) return;
    const records = spans.map((span) => toSpanRecord(span, this.config.anonymize));
    const emit = (part: SpanRecord[]): void => {
      const body = encodeTraces(this.config.resource, part);
      if (part.length > 1 && utf8Length(body) > MAX_PAYLOAD_BYTES) {
        const mid = part.length >> 1;
        emit(part.slice(0, mid));
        emit(part.slice(mid));
        return;
      }
      if (final) sendFinal(this.url!, body, this.headers);
      else send(this.url!, body, this.headers);
    };
    emit(records);
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}

function isPageHiding(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}
