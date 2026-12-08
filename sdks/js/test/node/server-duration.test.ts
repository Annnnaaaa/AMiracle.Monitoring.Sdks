import { metrics, SpanKind } from "@opentelemetry/api";
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { afterEach, describe, expect, it } from "vitest";
import { createSampler, ServerDurationFromSpans } from "../../src/node/otel.js";

let cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanup) await fn();
  cleanup = [];
  metrics.disable();
});

async function run(ratio: number, requests: number): Promise<{ counted: number; exported: number }> {
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 3_600_000 });
  const meterProvider = new MeterProvider({ readers: [reader] });
  metrics.setGlobalMeterProvider(meterProvider);
  const spanExporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({
    sampler: createSampler(ratio),
    spanProcessors: [new ServerDurationFromSpans(), new SimpleSpanProcessor(spanExporter)],
  });
  cleanup.push(() => provider.shutdown(), () => meterProvider.shutdown());

  // What Next.js does: its own server span per request, no HTTP instrumentation involved.
  const tracer = provider.getTracer("next.js");
  for (let i = 0; i < requests; i++) {
    tracer
      .startSpan("GET /orders", { kind: SpanKind.SERVER, attributes: { "http.request.method": "GET", "http.route": "/orders", "http.response.status_code": 200 } })
      .end();
  }
  await meterProvider.forceFlush();

  let counted = 0;
  for (const rm of metricExporter.getMetrics()) {
    for (const sm of rm.scopeMetrics) {
      for (const m of sm.metrics) {
        if (m.descriptor.name !== "http.server.request.duration") continue;
        for (const dp of m.dataPoints) counted += (dp.value as { count: number }).count;
      }
    }
  }
  return { counted, exported: spanExporter.getFinishedSpans().length };
}

describe("http.server.request.duration from framework server spans (review I2)", () => {
  it("counts every request at ratio 0 while exporting no span", async () => {
    const { counted, exported } = await run(0, 10);
    expect(counted).toBe(10);
    expect(exported).toBe(0);
  });

  it("counts every request at ratio 1 and exports them all", async () => {
    const { counted, exported } = await run(1, 10);
    expect(counted).toBe(10);
    expect(exported).toBe(10);
  });
});
