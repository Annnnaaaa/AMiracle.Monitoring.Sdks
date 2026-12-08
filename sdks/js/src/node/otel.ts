// OpenTelemetry wiring for Node: traces, metrics and logs over OTLP/HTTP+protobuf (global
// constraints: "OTLP over HTTP only"), console/pino/winston log bridges, and the propagator
// restricted to AMIRACLE_TRACE_PROPAGATION. Port of
// sdks/dotnet/AMiracle.Monitoring.AspNetCore/Telemetry.cs for Node.

import type { Context, Histogram, Span, TextMapGetter, TextMapPropagator, TextMapSetter } from "@opentelemetry/api";
import { context as otelContext, metrics as metricsApi, propagation as propagationApi, SpanKind, trace } from "@opentelemetry/api";
import { logs as logsApi, SeverityNumber } from "@opentelemetry/api-logs";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { PinoInstrumentation } from "@opentelemetry/instrumentation-pino";
import { RuntimeNodeInstrumentation } from "@opentelemetry/instrumentation-runtime-node";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";
import { WinstonInstrumentation } from "@opentelemetry/instrumentation-winston";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
  ParentBasedSampler,
  SamplingDecision,
  TraceIdRatioBasedSampler,
  type ReadableSpan,
  type Sampler,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-node";
import type { IncomingMessage, ClientRequest } from "node:http";
import { register as registerEsmLoaderHook } from "node:module";
import type { Settings } from "../core/settings.js";
import { withTimeout } from "./flush.js";

// Same batch limits as the .NET exporters (Telemetry.cs, Exporters.For): bounded so a dead
// backend cannot grow the process's memory (global constraints, spec A7).
const BATCH_MAX_QUEUE_SIZE = 2048;
const BATCH_MAX_EXPORT_BATCH_SIZE = 512;
const METRIC_EXPORT_INTERVAL_MS = 60_000;

/** OTEL_METRIC_EXPORT_INTERVAL (ms) when it is a positive whole number, as the .NET SDK honours
 *  it; otherwise a minute. */
export function metricExportInterval(env: Record<string, string | undefined> = process.env): number {
  const value = Number(env["OTEL_METRIC_EXPORT_INTERVAL"]);
  return Number.isInteger(value) && value > 0 ? value : METRIC_EXPORT_INTERVAL_MS;
}
// Shutdown must finish well inside Docker's grace period even against a black hole (brief):
// bounded above the per-signal export timeout, never below a sane floor.
const SHUTDOWN_SAFETY_MARGIN_MS = 3000;
const SHUTDOWN_FLOOR_MS = 5000;

export interface OtelHandle {
  /** Server-side headers of the incoming request each span belongs to, for Sentry's beforeSend
   *  (sentry.ts) to read -- never put on the span itself, which would export them over OTLP. */
  readonly incomingRequests: WeakMap<Span, IncomingRequestSnapshot>;
  flush(timeoutMs: number): Promise<void>;
  shutdown(): Promise<void>;
}

export interface IncomingRequestSnapshot {
  method?: string;
  url?: string;
  headers: Record<string, string>;
}

/** Undefined when telemetry is inert (no endpoint): nothing to start, matching .NET's
 *  "o.IngestEndpoint is null -> return builder" (AMiracleMonitoringExtensions.cs). */
export function startOtel(settings: Settings, resource: Record<string, string>): OtelHandle | undefined {
  if (!settings.enabled || !settings.ingestEndpoint) return undefined;

  const base = settings.ingestEndpoint.toString().replace(/\/+$/, "");
  const headers: Record<string, string> = settings.ingestKey ? { Authorization: `Bearer ${settings.ingestKey}` } : {};

  // url/headers/timeoutMillis are always given explicitly (never left to env fallback), so a
  // conflicting OTEL_EXPORTER_OTLP_ENDPOINT/_PROTOCOL/_HEADERS in the environment is ignored
  // (brief): the proto exporter classes only read env vars for options the constructor omits.
  const traceExporter = new OTLPTraceExporter({ url: `${base}/v1/traces`, headers, timeoutMillis: settings.exportTimeoutMs });
  const logExporter = new OTLPLogExporter({ url: `${base}/v1/logs`, headers, timeoutMillis: settings.exportTimeoutMs });
  const metricExporter = new OTLPMetricExporter({ url: `${base}/v1/metrics`, headers, timeoutMillis: settings.exportTimeoutMs });

  const spanProcessor = new BatchSpanProcessor(traceExporter, {
    maxQueueSize: BATCH_MAX_QUEUE_SIZE,
    maxExportBatchSize: BATCH_MAX_EXPORT_BATCH_SIZE,
  });
  const logProcessor = new BatchLogRecordProcessor({
    exporter: logExporter,
    maxQueueSize: BATCH_MAX_QUEUE_SIZE,
    maxExportBatchSize: BATCH_MAX_EXPORT_BATCH_SIZE,
  });
  const metricReader = new PeriodicExportingMetricReader({
    exporter: metricExporter,
    exportIntervalMillis: metricExportInterval(),
  });

  const incomingRequests = new WeakMap<Span, IncomingRequestSnapshot>();
  const propagator = createAllowedHostPropagator(settings.tracePropagation);

  // The stable HTTP semantic conventions (http.server.request.duration, url.path ...), which the
  // .NET SDK and the platform's alert rules use. The HTTP instrumentations still default to the
  // old ones and read OTEL_SEMCONV_STABILITY_OPT_IN when constructed, so it is set for exactly
  // that long and then put back: the app's environment (and its child processes') is unchanged.
  // An app's own choice is left alone.
  const optIn = process.env["OTEL_SEMCONV_STABILITY_OPT_IN"];
  if (optIn === undefined) process.env["OTEL_SEMCONV_STABILITY_OPT_IN"] = "http";
  let httpInstrumentations: [HttpInstrumentation, UndiciInstrumentation];
  try {
    httpInstrumentations = [new HttpInstrumentation({ requestHook: captureIncomingRequest(incomingRequests) }), new UndiciInstrumentation()];
  } finally {
    if (optIn === undefined) delete process.env["OTEL_SEMCONV_STABILITY_OPT_IN"];
  }

  const sdk = new NodeSDK({
    resource: resourceFromAttributes(resource),
    textMapPropagator: propagator,
    sampler: createSampler(settings.traceSampleRatio),
    spanProcessors: [spanProcessor, new ServerDurationFromSpans()],
    logRecordProcessors: [logProcessor],
    metricReaders: [metricReader],
    instrumentations: [
      ...httpInstrumentations,
      new RuntimeNodeInstrumentation(),
      new PinoInstrumentation(),
      // `@opentelemetry/winston-transport` is listed in this package's own dependencies (not
      // just pulled in transitively) even though nothing here imports it directly: it is only an
      // optional `require()` inside instrumentation-winston itself (wrapped in a try/catch, so a
      // plain Node run tolerates it being absent), but webpack -- unlike Turbopack, and unlike
      // plain Node's own `require()` -- still resolves every `require()` call site at bundle
      // time regardless of the try/catch around it, and fails the whole build with "Module not
      // found" when it is missing (found via Task 6's `withAMiracle` fixture test, which forces a
      // webpack build; `@sentry/nextjs`/`@sentry/webpack-plugin` would have hit the exact same
      // failure). Installing it also means winston logs are now actually forwarded through this
      // instrumentation's own OTel transport, not just through this package's separate breadcrumb
      // bridge (sentry.ts) -- a strict improvement, not just a build workaround.
      new WinstonInstrumentation(),
    ],
  });

  sdk.start();
  const restoreConsole = bridgeConsole();

  const exportTimeoutMs = settings.exportTimeoutMs;
  return {
    incomingRequests,
    async flush(timeoutMs = exportTimeoutMs) {
      await withTimeout(
        Promise.allSettled([spanProcessor.forceFlush(), logProcessor.forceFlush(), metricReader.forceFlush()]),
        timeoutMs,
      );
    },
    async shutdown() {
      restoreConsole();
      const bound = Math.max(exportTimeoutMs + SHUTDOWN_SAFETY_MARGIN_MS, SHUTDOWN_FLOOR_MS);
      await withTimeout(sdk.shutdown().catch(() => undefined), bound);
      // Release the global API registrations NodeSDK.start() made (trace/context/propagation/
      // metrics each refuse a second registerGlobal while one is still in place): without this,
      // a later startMonitoring() in the same process -- a legitimate restart, or simply the
      // next test in this package's own suite -- would construct a new NodeSDK whose providers
      // silently never become the active ones, leaving the just-shut-down (and now inert)
      // providers in charge of every span, metric and log record.
      trace.disable();
      otelContext.disable();
      propagationApi.disable();
      metricsApi.disable();
      logsApi.disable();
    },
  };
}

/**
 * Node's http/https/pino/winston instrumentation patches the CommonJS module cache
 * (require-in-the-middle); a plain ESM `import "http"` in the app never goes through that
 * cache, so it is silently left unpatched. `module.register` installs the matching ESM
 * loader hook (import-in-the-middle) so an app's *later* ESM imports of these modules are
 * instrumented too -- it cannot retroactively patch a module the app already imported before
 * calling startMonitoring(), which is why `/node/register` (register.ts), used via `node
 * --import`, is the more reliable path for an all-ESM app. Best effort and version-guarded:
 * older Node 20.x builds do not have `module.register` at all.
 */
let esmLoaderHookInstalled = false;
export function installEsmLoaderHook(): void {
  if (esmLoaderHookInstalled || typeof registerEsmLoaderHook !== "function") return;
  esmLoaderHookInstalled = true;
  try {
    registerEsmLoaderHook("@opentelemetry/instrumentation/hook.mjs", import.meta.url);
  } catch {
    // Already registered by something else, or unsupported here; http/pino/winston imported
    // via require() and undici (diagnostics_channel-based) are unaffected either way.
  }
}

/**
 * Only the server side of HttpInstrumentation's requestHook (an IncomingMessage has no
 * `getHeader`; a ClientRequest does) -- outgoing requests are not this function's concern.
 * Stashed out of band (never as a span attribute) because span attributes travel over OTLP;
 * these headers are for Sentry's beforeSend only, read back by span identity in sentry.ts.
 */
function captureIncomingRequest(store: WeakMap<Span, IncomingRequestSnapshot>) {
  return (span: Span, request: ClientRequest | IncomingMessage): void => {
    if (typeof (request as ClientRequest).getHeader === "function") return; // outgoing request
    const req = request as IncomingMessage;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers[key] = value;
      else if (Array.isArray(value)) headers[key] = value.join(", ");
    }
    store.set(span, { method: req.method, url: req.url, headers });
  };
}

/** The instrumentation that records http.server.request.duration itself, when it owns the server. */
const HTTP_INSTRUMENTATION = "@opentelemetry/instrumentation-http";

/**
 * http.server.request.duration from the server spans a framework starts itself, for when the
 * HTTP instrumentation never saw the server: Next.js creates its HTTP server before
 * instrumentation.ts runs. Only a request's outermost server span counts: one from the HTTP
 * instrumentation, or one under a local parent, is skipped, so no request is counted twice. Counts every request: the sampler records ratio-dropped server roots without sampling them.
 */
export class ServerDurationFromSpans implements SpanProcessor {
  private histogram: Histogram | undefined;

  onStart(): void {}

  onEnd(span: ReadableSpan): void {
    try {
      if (span.kind !== SpanKind.SERVER || span.instrumentationScope.name === HTTP_INSTRUMENTATION) return;
      // A local parent means an outer server span (the HTTP instrumentation's) already counts it.
      if (span.parentSpanContext && !span.parentSpanContext.isRemote) return;
      const a = span.attributes;
      const method = a["http.request.method"] ?? a["http.method"];
      if (typeof method !== "string") return; // not an HTTP request span
      const status = Number(a["http.response.status_code"] ?? a["http.status_code"]);
      const route = a["http.route"] ?? a["next.route"];
      this.histogram ??= metricsApi.getMeter("amiracle-monitoring").createHistogram("http.server.request.duration", {
        unit: "s",
        description: "Duration of HTTP server requests.",
        advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10] },
      });
      this.histogram.record(span.duration[0] + span.duration[1] / 1e9, {
        "http.request.method": method,
        ...(Number.isFinite(status) && status > 0 ? { "http.response.status_code": status } : {}),
        ...(typeof route === "string" ? { "http.route": route } : {}),
        ...(status >= 500 ? { "error.type": String(status) } : {}),
      });
    } catch {
      // Telemetry never throws into the app.
    }
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/** A request to the browser tunnel (tunnel/index.ts): `/_m/<kind>` at the end of the path, so a
 *  Next.js basePath (`/market/_m/l`) matches too. Its requests are monitoring traffic. */
const TUNNEL_PATH = /\/_m\/[tlea](?:$|[?#])/;
const TUNNEL_SPAN_NAME = /^[A-Z]+ \S*\/_m\/[tlea](?:$|[?#\s])/;

/**
 * Parent-based sampling at AMIRACLE_TRACE_SAMPLE_RATIO (a request continues its caller's
 * decision, as in .NET), except that a request to the browser tunnel is never recorded: a
 * framework such as Next.js starts its own server span for every browser telemetry batch, named
 * "<METHOD> <url>" with http.target, and its children follow the root's decision. A server root
 * that the ratio drops is recorded but not sampled, so the request metric still counts it.
 */
export function createSampler(ratio: number): Sampler {
  const inner = new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) });
  return {
    shouldSample(context, traceId, spanName, spanKind, attributes, links) {
      const target = attributes["http.target"] ?? attributes["url.path"];
      const tunnel = (typeof target === "string" && TUNNEL_PATH.test(target)) || TUNNEL_SPAN_NAME.test(spanName);
      // Server spans only: an outgoing call to some other service's /_m/ path is the app's own.
      if (spanKind === SpanKind.SERVER && tunnel) {
        return { decision: SamplingDecision.NOT_RECORD };
      }
      const result = inner.shouldSample(context, traceId, spanName, spanKind, attributes, links);
      // A request the ratio drops is still RECORDED (not sampled) when it is a server root: the
      // span is never exported (processors export sampled spans only), but ServerDurationFromSpans
      // sees it, so a framework-started server (Next.js) counts every request in
      // http.server.request.duration, as Express does through the HTTP instrumentation (review I2).
      // Its children follow the unsampled local parent and stay NOT_RECORD.
      if (result.decision === SamplingDecision.NOT_RECORD && spanKind === SpanKind.SERVER) {
        const parent = trace.getSpanContext(context);
        if (!parent || parent.isRemote) return { ...result, decision: SamplingDecision.RECORD };
      }
      return result;
    },
    toString: () => `AMiracleSampler{${inner.toString()}}`,
  };
}

/**
 * traceparent only to the hosts in AMIRACLE_TRACE_PROPAGATION (global constraints), not even
 * the app's own other services unless they are listed: the
 * client span already carries `server.address` as an attribute (instrumentation-http and
 * instrumentation-undici both set it before propagation.inject runs), so this reads it off the
 * active span rather than needing the carrier to expose the destination itself.
 */
export function createAllowedHostPropagator(allowedHosts: string[]): TextMapPropagator {
  const inner = new W3CTraceContextPropagator();
  const allowed = new Set(allowedHosts.map((h) => h.toLowerCase()));

  return {
    inject<C>(context: Context, carrier: C, setter: TextMapSetter<C>): void {
      if (allowed.size === 0) return;
      const span = trace.getSpan(context) as unknown as { attributes?: Record<string, unknown> } | undefined;
      const host = span?.attributes?.["server.address"];
      if (typeof host === "string" && allowed.has(host.toLowerCase())) inner.inject(context, carrier, setter);
    },
    extract<C>(context: Context, carrier: C, getter: TextMapGetter<C>): Context {
      return inner.extract(context, carrier, getter);
    },
    fields(): string[] {
      return inner.fields();
    },
  };
}

/**
 * `console.error` becomes a log record carrying the active trace ID (brief, Review Focus 1's
 * sibling requirement): there is no official OTel instrumentation for plain console, unlike
 * pino/winston above, so this is the SDK's own small bridge. Returns a restorer for shutdown.
 */
function bridgeConsole(): () => void {
  const logger = logsApi.getLogger("amiracle-monitoring-console");
  const original = console.error;
  console.error = (...args: unknown[]): void => {
    try {
      logger.emit({
        severityNumber: SeverityNumber.ERROR,
        severityText: "ERROR",
        body: formatConsoleArgs(args),
        context: otelContext.active(),
      });
    } catch {
      // Telemetry never throws into the app (global constraints).
    }
    original.apply(console, args as []);
  };
  return () => {
    console.error = original;
  };
}

function formatConsoleArgs(args: unknown[]): string {
  return args.map((a) => (typeof a === "string" ? a : stringifySafely(a))).join(" ");
}

function stringifySafely(value: unknown): string {
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
