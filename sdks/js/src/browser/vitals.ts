// Core Web Vitals as log records (spec §2): "event.name = web_vital", with name/value/rating/
// route attributes, plus the active trace ID when one exists so a slow vital and the span that
// caused it are both findable from the same trace. Sent as OTLP/JSON logs through `encodeLogs`
// (Task 1) over the same path as everything else: tunnel's `/l`, or the ingest endpoint directly
// in direct mode.

import { trace } from "@opentelemetry/api";
import { encodeLogs, type LogRecord } from "../core/otlp-json.js";
import { routeKey } from "./navigation.js";
import { send } from "./transport.js";

const SEVERITY_INFO = 9; // OTel SeverityNumber.INFO, inlined to avoid a dependency on @opentelemetry/api-logs just for a constant.

export interface VitalsConfig {
  resource: Record<string, string>;
  transport: "tunnel" | "direct";
  tunnel: string;
  ingestUrl?: string;
  publicKey?: string;
  anonymize: (url: string) => string;
}

// Structural subset of web-vitals' own `Metric` type (name/value/rating), declared locally
// rather than imported from "web-vitals" so this file's static import graph stays free of it --
// only `startVitals`'s dynamic imports below pull the library in (bundle budget, brief Step 3/4).
interface WebVitalMetric {
  name: "LCP" | "INP" | "CLS" | "FCP" | "TTFB";
  value: number;
  rating: "good" | "needs-improvement" | "poor";
}

function toLogRecord(metric: WebVitalMetric, config: VitalsConfig): LogRecord {
  const route = routeKey(config.anonymize(window.location.pathname + window.location.search + window.location.hash));
  const span = trace.getActiveSpan();
  const ctx = span?.spanContext();
  return {
    timeNs: BigInt(Date.now()) * 1_000_000n,
    severity: SEVERITY_INFO,
    body: "web_vital",
    traceId: ctx?.traceId,
    spanId: ctx?.spanId,
    attributes: {
      "event.name": "web_vital",
      name: metric.name,
      value: metric.value,
      rating: metric.rating,
      route,
    },
  };
}

function sendVital(metric: WebVitalMetric, config: VitalsConfig): void {
  const body = encodeLogs(config.resource, [toLogRecord(metric, config)]);
  if (config.transport === "tunnel") {
    send(`${config.tunnel}/l`, body);
  } else {
    // Inert without configuration (global constraints), and never sent unauthenticated
    // (controller ruling R11) -- `index.ts` already checks this before even calling
    // `startVitals` (and warns there, once, naming the missing option); repeated here
    // defensively in case this function is ever reached directly.
    if (!config.ingestUrl || !config.publicKey) return;
    send(`${config.ingestUrl.replace(/\/+$/, "")}/v1/logs`, body, { authorization: `Bearer ${config.publicKey}` });
  }
}

/** Starts the `web-vitals` listeners. Caller is responsible for only calling this when the
 *  `vitals` feature is enabled, so this module (and `web-vitals` itself) is never imported
 *  otherwise (bundle budget, brief Step 3/4). */
export async function startVitals(config: VitalsConfig): Promise<void> {
  const [{ onLCP }, { onINP }, { onCLS }, { onFCP }, { onTTFB }] = await Promise.all([
    import("web-vitals/onLCP.js"),
    import("web-vitals/onINP.js"),
    import("web-vitals/onCLS.js"),
    import("web-vitals/onFCP.js"),
    import("web-vitals/onTTFB.js"),
  ]);

  const report = (metric: WebVitalMetric): void => sendVital(metric, config);
  onLCP(report);
  onINP(report);
  onCLS(report);
  onFCP(report);
  onTTFB(report);
}
