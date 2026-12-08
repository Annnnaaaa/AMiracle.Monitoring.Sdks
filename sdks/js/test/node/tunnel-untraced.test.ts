import { createRequire } from "node:module";
import { SpanKind, trace } from "@opentelemetry/api";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSettings } from "../../src/core/settings.js";
import { startMonitoring, type MonitoringHandle } from "../../src/node/index.js";
import { handleTunnel } from "../../src/tunnel/index.js";
import { startReceiver, type Receiver } from "../support/otlp-receiver.js";

// The tunnel forwards the browser's telemetry with fetch. Under the Node SDK that fetch would be
// traced like any other outgoing call, so every browser batch would add spans of the monitoring
// traffic itself to the app's traces (seen in a pilot app). The OTLP exporters avoid this by
// sending with tracing suppressed; the tunnel must do the same.

let own: Receiver | undefined;
let destination: Receiver | undefined;
let handle: MonitoringHandle | undefined;

afterEach(async () => {
  await handle?.shutdown();
  handle = undefined;
  await own?.stop();
  await destination?.stop();
  own = destination = undefined;
});

const key = (s: string) => "amk_srv_" + s.repeat(24).slice(0, 24);

describe("the tunnel's forwarding under the Node SDK", () => {
  it("is not traced, while the app's own outgoing calls still are", async () => {
    own = await startReceiver();
    destination = await startReceiver();
    handle = startMonitoring({ ingestEndpoint: new URL(own.url), ingestKey: key("o"), exportTimeoutMs: 2000 });

    const settings = resolveSettings({}, { defaultApp: "t", ingestEndpoint: new URL(destination.url), ingestKey: key("d") });
    const request = new Request("https://app.example/_m/l", {
      method: "POST",
      headers: { origin: "https://app.example", "content-type": "application/x-protobuf" },
      body: new Uint8Array([1, 2, 3]),
    });
    // Inside an app span: the forwarding must stay out of whatever trace is active.
    await trace.getTracer("test").startActiveSpan("POST /orders", async (span) => {
      await handleTunnel(request, "l", { settings });
      await destination!.waitFor((rs) => rs.some((r) => r.path === "/v1/logs"));
      await fetch(`${destination!.url}/app-call`).catch(() => undefined); // the app's own call
      span.end();
    });
    await handle.flush();

    const spans = own.requests.filter((r) => r.path === "/v1/traces").flatMap((r) => own!.decodeTraces(r));
    const urls = spans.map((s) => JSON.stringify(s));
    expect(urls.some((u) => u.includes("/app-call")), "the app's own fetch should still be traced").toBe(true);
    expect(urls.some((u) => u.includes("/v1/logs")), "the tunnel's forwarding was traced").toBe(false);
  });

  it("drops the server spans a framework starts for a tunnel request, and their children", async () => {
    own = await startReceiver();
    handle = startMonitoring({ ingestEndpoint: new URL(own.url), ingestKey: key("o"), exportTimeoutMs: 2000 });
    const tracer = trace.getTracer("framework");

    // How Next.js starts its request span: named "<METHOD> <url>", with http.target, before routing.
    const server = SpanKind.SERVER;
    tracer.startActiveSpan("POST /_m/l", { kind: server, attributes: { "http.method": "POST", "http.target": "/_m/l" } }, (root) => {
      tracer.startSpan("executing api route (app) /_m/[kind]").end();
      root.end();
    });
    // Under a Next.js basePath the tunnel is /market/_m/<kind>.
    tracer.startActiveSpan("POST /market/_m/t", { kind: server, attributes: { "http.target": "/market/_m/t?x=1" } }, (root) => root.end());
    tracer.startActiveSpan("GET /orders", { kind: server, attributes: { "http.method": "GET", "http.target": "/orders" } }, (root) => root.end());
    // Not the tunnel: an outgoing call to another service's /_m/ path, and an app route under /_m/.
    tracer.startSpan("GET", { kind: SpanKind.CLIENT, attributes: { "url.path": "/_m/l" } }).end();
    tracer.startActiveSpan("GET /_m/orders", { kind: server, attributes: { "http.target": "/_m/orders" } }, (root) => root.end());
    await handle.flush();

    const names = own.requests.filter((r) => r.path === "/v1/traces").flatMap((r) => own!.decodeTraces(r)).map((s) => s.name);
    expect(names).toContain("GET /orders");
    expect(names).toContain("GET");
    expect(names).toContain("GET /_m/orders");
    expect(names.filter((n) => /\/_m\/[tlea]$/.test(n))).toEqual([]);
    expect(names).not.toContain("executing api route (app) /_m/[kind]");
  });
});

describe("trace sampling under the Node SDK", () => {
  it("applies AMIRACLE_TRACE_SAMPLE_RATIO: at 0 no new trace is recorded", async () => {
    own = await startReceiver();
    handle = startMonitoring({ ingestEndpoint: new URL(own.url), ingestKey: key("o"), traceSampleRatio: 0, exportTimeoutMs: 2000 });

    trace.getTracer("app").startActiveSpan("GET /orders", (root) => root.end());
    await handle.flush();

    const spans = own.requests.filter((r) => r.path === "/v1/traces").flatMap((r) => own!.decodeTraces(r));
    expect(spans).toEqual([]);
  });
});

describe("HTTP semantic conventions under the Node SDK", () => {
  it("uses the stable ones, without leaving the setting in the app's environment", async () => {
    const before = process.env["OTEL_SEMCONV_STABILITY_OPT_IN"];
    delete process.env["OTEL_SEMCONV_STABILITY_OPT_IN"];
    own = await startReceiver();
    handle = startMonitoring({ ingestEndpoint: new URL(own.url), ingestKey: key("o"), exportTimeoutMs: 2000 });
    expect(process.env["OTEL_SEMCONV_STABILITY_OPT_IN"]).toBeUndefined();

    // A real outgoing call through the instrumented http module: its metric has the stable name.
    const http = createRequire(import.meta.url)("http") as typeof import("node:http");
    await new Promise<void>((resolve) => http.get(`${own!.url}/probe`, (res) => res.resume().on("end", () => resolve())).on("error", () => resolve()));
    await handle.flush();
    const metrics = own.requests.filter((r) => r.path === "/v1/metrics").map((r) => Buffer.from(r.body).toString("latin1")).join("");
    expect(metrics).toContain("http.client.request.duration");
    if (before !== undefined) process.env["OTEL_SEMCONV_STABILITY_OPT_IN"] = before;
  });
});

describe("metric export interval", () => {
  it("honours OTEL_METRIC_EXPORT_INTERVAL, and is a minute otherwise", async () => {
    const { metricExportInterval } = await import("../../src/node/otel.js");
    expect(metricExportInterval({ OTEL_METRIC_EXPORT_INTERVAL: "2000" })).toBe(2000);
    expect(metricExportInterval({})).toBe(60_000);
    expect(metricExportInterval({ OTEL_METRIC_EXPORT_INTERVAL: "soon" })).toBe(60_000);
    expect(metricExportInterval({ OTEL_METRIC_EXPORT_INTERVAL: "-5" })).toBe(60_000);
  });
});

describe("the server request metric when a framework owns the HTTP server (Next.js)", () => {
  it("is recorded from the framework's server spans, and never twice for the HTTP instrumentation's own", async () => {
    own = await startReceiver();
    handle = startMonitoring({ ingestEndpoint: new URL(own.url), ingestKey: key("o"), exportTimeoutMs: 2000 });

    // Next.js starts its HTTP server before instrumentation.ts runs, so only its own spans exist.
    trace.getTracer("next.js").startSpan("GET /orders/[id]", {
      kind: SpanKind.SERVER,
      attributes: { "http.method": "GET", "http.status_code": 200, "http.route": "/orders/[id]" },
    }).end();
    trace.getTracer("@opentelemetry/instrumentation-http").startSpan("GET", {
      kind: SpanKind.SERVER,
      attributes: { "http.request.method": "GET", "http.route": "/counted-by-the-instrumentation" },
    }).end();
    // When the HTTP instrumentation does see the server, the framework's span is its child: the
    // request is already counted.
    trace.getTracer("@opentelemetry/instrumentation-http").startActiveSpan("GET", { kind: SpanKind.SERVER }, (outer) => {
      trace.getTracer("next.js").startSpan("GET /twice", {
        kind: SpanKind.SERVER,
        attributes: { "http.method": "GET", "http.status_code": 200, "http.route": "/twice" },
      }).end();
      outer.end();
    });
    await handle.flush();

    const metrics = own.requests.filter((r) => r.path === "/v1/metrics").map((r) => Buffer.from(r.body).toString("latin1")).join("");
    expect(metrics).toContain("http.server.request.duration");
    expect(metrics).toContain("/orders/[id]");
    expect(metrics).not.toContain("/counted-by-the-instrumentation");
    expect(metrics).not.toContain("/twice");
  });
});
