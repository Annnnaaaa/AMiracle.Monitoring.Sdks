import type { Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startMonitoring, type MonitoringHandle } from "../../src/node/index.js";
import { startReceiver, type Receiver } from "../support/otlp-receiver.js";

// vitest/vite-node's own module loader does not route a dynamic `import("node:http")` through
// Node's real ESM resolution, so the ESM loader hook startMonitoring() installs (otel.ts's
// installEsmLoaderHook) never sees it; `createRequire` reaches Node's actual `require`, which
// require-in-the-middle (and so instrumentation-http) does hook.
const nodeRequire = createRequire(import.meta.url);
function httpModule(): typeof import("node:http") {
  return nodeRequire("http") as typeof import("node:http");
}

let receiver: Receiver | undefined;
let handle: MonitoringHandle | undefined;
let server: Server | undefined;

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  await handle?.shutdown();
  handle = undefined;
  await receiver?.stop();
  receiver = undefined;
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  delete process.env.OTEL_EXPORTER_OTLP_PROTOCOL;
  delete process.env.OTEL_EXPORTER_OTLP_HEADERS;
});

function ingestKey(suffix: string): string {
  return "amk_srv_" + suffix.repeat(24).slice(0, 24);
}

describe("startMonitoring (Node): tracing and logs", () => {
  it("a server span and a client span land in one trace, as protobuf with Bearer <key>; console.error carries the trace id", async () => {
    receiver = await startReceiver();
    handle = startMonitoring({
      ingestEndpoint: new URL(receiver.url),
      ingestKey: ingestKey("a"),
      exportTimeoutMs: 2000,
      // Loopback host allow-listed so this self-call joins one trace (see the dedicated
      // propagation test below for the restriction itself).
      tracePropagation: ["127.0.0.1"],
    });

    server = httpModule().createServer((_req, res) => {
      console.error("handling request");
      res.end("ok");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const response = await fetch(`http://127.0.0.1:${port}/hello`);
    await response.text();
    // The server-side span ends on the response's own "close" event, which can land a tick
    // after the client already saw the body -- give it a turn before flushing.
    await new Promise((resolve) => setTimeout(resolve, 50));

    await handle.flush();

    const traceReqs = receiver.requests.filter((r) => r.path === "/v1/traces");
    expect(traceReqs.length).toBeGreaterThan(0);
    expect(traceReqs[0]!.contentType).toBe("application/x-protobuf");
    expect(traceReqs[0]!.authorization).toBe(`Bearer ${handle.settings.ingestKey}`);

    const spans = traceReqs.flatMap((r) => receiver!.decodeTraces(r));
    const serverSpan = spans.find((s) => s.kind === 2);
    const clientSpan = spans.find((s) => s.kind === 3);
    expect(serverSpan).toBeDefined();
    expect(clientSpan).toBeDefined();
    expect(serverSpan!.traceId).toBe(clientSpan!.traceId);

    const logReqs = receiver.requests.filter((r) => r.path === "/v1/logs");
    expect(logReqs.length).toBeGreaterThan(0);
    const logs = logReqs.flatMap((r) => receiver!.decodeLogs(r));
    const errorLog = logs.find((l) => l.traceId === serverSpan!.traceId);
    expect(errorLog).toBeDefined();
    expect(String(errorLog!.body)).toContain("handling request");
  });

  it("ignores conflicting OTEL_EXPORTER_OTLP_ENDPOINT/_PROTOCOL/_HEADERS", async () => {
    receiver = await startReceiver();
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://192.0.2.1:1"; // unroutable (TEST-NET-1, RFC 5737)
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL = "grpc";
    process.env.OTEL_EXPORTER_OTLP_HEADERS = "authorization=Bearer wrong-key";

    handle = startMonitoring({ ingestEndpoint: new URL(receiver.url), ingestKey: ingestKey("b"), exportTimeoutMs: 2000 });
    console.error("probe");
    await handle.flush();

    const logReqs = await receiver.waitFor((rs) => rs.some((r) => r.path === "/v1/logs"));
    const logReq = logReqs.find((r) => r.path === "/v1/logs")!;
    expect(logReq.authorization).toBe(`Bearer ${handle.settings.ingestKey}`);
  });

  it("startMonitoring() called twice is idempotent: one span per request at the receiver", async () => {
    receiver = await startReceiver();
    const first = startMonitoring({ ingestEndpoint: new URL(receiver.url), ingestKey: ingestKey("c"), exportTimeoutMs: 2000 });
    const second = startMonitoring({ ingestEndpoint: new URL(receiver.url), ingestKey: ingestKey("d"), exportTimeoutMs: 2000 });
    handle = first;

    expect(second).toBe(first);
    expect(first.settings.warnings.some((w) => w.includes("more than once"))).toBe(true);

    server = httpModule().createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    await (await fetch(`http://127.0.0.1:${port}/once`)).text();

    await handle.flush();

    const spans = receiver.requests.filter((r) => r.path === "/v1/traces").flatMap((r) => receiver!.decodeTraces(r));
    expect(spans.filter((s) => s.kind === 2)).toHaveLength(1);
  });

  it("sends traceparent only to the host listed in AMIRACLE_TRACE_PROPAGATION", async () => {
    receiver = await startReceiver("0.0.0.0");
    const port = Number(new URL(receiver.url).port);
    handle = startMonitoring({
      ingestEndpoint: new URL(receiver.url),
      ingestKey: ingestKey("e"),
      exportTimeoutMs: 2000,
      tracePropagation: ["127.0.0.1"],
    });

    await (await fetch(`http://127.0.0.1:${port}/allowed`)).text();
    await (await fetch(`http://127.0.0.2:${port}/other`)).text();

    await receiver.waitFor((rs) => rs.some((r) => r.path === "/allowed") && rs.some((r) => r.path === "/other"));

    const allowed = receiver.requests.find((r) => r.path === "/allowed")!;
    const other = receiver.requests.find((r) => r.path === "/other")!;
    expect(allowed.headers["traceparent"]).toBeDefined();
    expect(other.headers["traceparent"]).toBeUndefined();
  });
});

describe("startMonitoring (Node): inert configuration", () => {
  it("with no key, exports nothing and logs one line saying telemetry is not exported", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      handle = startMonitoring({ ingestKey: undefined, ingestEndpoint: undefined, sentryDsn: undefined });

      expect(handle.settings.ingestEndpoint).toBeUndefined();
      const lines = logSpy.mock.calls.map((call) => call.join(" "));
      expect(lines.some((l) => l.includes("telemetry is not exported"))).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });
});
