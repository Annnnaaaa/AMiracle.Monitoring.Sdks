import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startReceiver, type Receiver } from "../support/otlp-receiver.js";
import { startTestWorker, type TestWorker } from "../support/edge-worker.js";

// Edge logs and the server request metric (conformance C1-C4 for a Worker): console calls made
// inside a monitored request become log records of its trace, scrubbed; each request records
// http.server.request.duration. Runs the real Worker under workerd (Miniflare).

const FIXTURE = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "worker-logs.ts");

let receiver: Receiver | undefined;
let worker: TestWorker | undefined;

afterEach(async () => {
  await worker?.dispose();
  worker = undefined;
  await receiver?.stop();
  receiver = undefined;
});

async function start(extra: Record<string, string> = {}): Promise<void> {
  receiver = await startReceiver();
  worker = await startTestWorker(FIXTURE, {
    ...extra,
    AMIRACLE_APP: "edge-app",
    AMIRACLE_ENV: "test",
    AMIRACLE_RELEASE: "edge-1",
    AMIRACLE_INGEST_ENDPOINT: receiver.url,
    AMIRACLE_INGEST_KEY: "amk_srv_" + "e".repeat(24),
  });
}

describe("edge logs", () => {
  it("console calls in a request are exported as scrubbed log records of its trace", async () => {
    await start();
    await worker!.dispatchFetch("http://worker.test/log");

    const [logsReq] = await receiver!.waitFor((rs) => rs.some((r) => r.path === "/v1/logs"), 10_000);
    const logs = receiver!.requests.find((r) => r.path === "/v1/logs")!;
    const text = String(logs.body);
    expect(text).not.toContain("edge-pw-0001");
    expect(text).not.toContain("edge-key-0002");
    expect(text).not.toContain("ann@example.com");
    const records = JSON.parse(text).resourceLogs[0].scopeLogs[0].logRecords as Array<Record<string, unknown>>;
    expect(records).toHaveLength(2);
    const info = records[0] as { severityNumber: number; traceId: string; attributes: Array<{ key: string; value: { stringValue?: string } }>; body: { stringValue: string } };
    expect(info.severityNumber).toBe(9);
    expect(info.attributes.find((a) => a.key === "marker")?.value.stringValue).toBe("edge-m1");
    expect(info.body.stringValue).toContain("edge log for");
    expect(records[1]).toMatchObject({ severityNumber: 13, body: { stringValue: "plain warning 42" } });

    await receiver!.waitFor((rs) => rs.some((r) => r.path === "/v1/traces"), 10_000);
    const spans = JSON.parse(String(receiver!.requests.find((r) => r.path === "/v1/traces")!.body)).resourceSpans[0].scopeSpans[0].spans as Array<{ traceId: string }>;
    expect(info.traceId).toBe(spans[0]!.traceId);
    expect(logsReq).toBeDefined();
  });
});

describe("edge server request metric", () => {
  it("records http.server.request.duration for each request, with the app's identity", async () => {
    await start();
    await worker!.dispatchFetch("http://worker.test/other");

    await receiver!.waitFor((rs) => rs.some((r) => r.path === "/v1/metrics"), 10_000);
    const body = JSON.parse(String(receiver!.requests.find((r) => r.path === "/v1/metrics")!.body));
    const rm = body.resourceMetrics[0];
    const resource = Object.fromEntries(rm.resource.attributes.map((a: { key: string; value: { stringValue: string } }) => [a.key, a.value.stringValue]));
    expect(resource).toMatchObject({ app: "edge-app", env: "test", release: "edge-1" });
    const metric = rm.scopeMetrics[0].metrics[0];
    expect(metric.name).toBe("http.server.request.duration");
    expect(metric.unit).toBe("s");
    const point = metric.histogram.dataPoints[0];
    expect(point.count).toBe("1");
    expect(point.attributes).toEqual(expect.arrayContaining([{ key: "http.request.method", value: { stringValue: "GET" } }]));
  });
});

describe("getActiveSpan", () => {
  it("is the request's own span, so a handler can mark it and read its trace id", async () => {
    await start();
    const res = await worker!.dispatchFetch("http://worker.test/marked");
    const { traceId } = (await res.json()) as { traceId: string };

    await receiver!.waitFor((rs) => rs.some((r) => r.path === "/v1/traces"), 10_000);
    const spans = JSON.parse(String(receiver!.requests.find((r) => r.path === "/v1/traces")!.body)).resourceSpans[0].scopeSpans[0].spans as Array<{
      traceId: string;
      kind: number;
      attributes: Array<{ key: string; value: { stringValue?: string } }>;
    }>;
    const server = spans.find((s) => s.kind === 2)!;
    expect(server.traceId).toBe(traceId);
    expect(server.attributes.find((a) => a.key === "conformance.marker")?.value.stringValue).toBe("edge-mark");
  });
});

describe("edge logs, beyond the sampled response", () => {
  const allLogText = () => receiver!.requests.filter((r) => r.path === "/v1/logs").map((r) => String(r.body)).join("");

  it("are exported for an unsampled trace too, as on Node", async () => {
    await start({ AMIRACLE_TRACE_SAMPLE_RATIO: "0" });
    await worker!.dispatchFetch("http://worker.test/log");
    await receiver!.waitFor((rs) => rs.some((r) => r.path === "/v1/logs"), 10_000);
    expect(allLogText()).toContain("edge-m1");
  });

  it("include what the app's waitUntil work logs after the response", async () => {
    await start();
    await worker!.dispatchFetch("http://worker.test/background");
    await receiver!.waitFor(() => allLogText().includes("late background log"), 10_000);
    expect(allLogText()).toContain("late background log");
  });
});
