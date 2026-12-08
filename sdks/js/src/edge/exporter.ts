// Sends this package's own OTLP/JSON (core/otlp-json.ts) to the ingest gate over `fetch`,
// bounded by `settings.exportTimeoutMs`, never throwing into the caller (global constraints:
// "no telemetry call throws into application code"). `realFetch` is captured at module load --
// before `tracer.ts`'s `instrumentFetch()` has any chance to patch `globalThis.fetch` -- so this
// module's own export calls are never themselves turned into a traced "fetch" span (they are
// also excluded via `TraceContext.ignoreHosts`, but this is the belt-and-suspenders version: it
// holds even if this file is ever used before a context exists, or from a context that forgot to
// list the ingest host).

import { encodeLogs, encodeMetrics, encodeTraces, type HistogramPoint, type LogRecord, type SpanRecord } from "../core/otlp-json.js";
import type { Settings } from "../core/settings.js";

const realFetch: typeof fetch = globalThis.fetch;

export async function exportSpans(settings: Settings, resource: Record<string, string>, spans: SpanRecord[]): Promise<void> {
  if (spans.length > 0) await post(settings, "traces", () => encodeTraces(resource, spans));
}

export async function exportLogs(settings: Settings, resource: Record<string, string>, logs: LogRecord[]): Promise<void> {
  if (logs.length > 0) await post(settings, "logs", () => encodeLogs(resource, logs));
}

export async function exportMetrics(settings: Settings, resource: Record<string, string>, points: HistogramPoint[]): Promise<void> {
  if (points.length > 0) await post(settings, "metrics", () => encodeMetrics(resource, points));
}

async function post(settings: Settings, signal: "traces" | "logs" | "metrics", body: () => string): Promise<void> {
  if (!settings.enabled || !settings.ingestEndpoint) return; // inert without configuration

  const base = settings.ingestEndpoint.toString().replace(/\/+$/, "");
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (settings.ingestKey) headers["authorization"] = `Bearer ${settings.ingestKey}`;

  try {
    await realFetch(`${base}/v1/${signal}`, {
      method: "POST",
      headers,
      body: body(),
      signal: AbortSignal.timeout(settings.exportTimeoutMs),
    });
  } catch {
    // Telemetry never harms an app (global constraints): a dead or slow backend never surfaces here.
  }
}
