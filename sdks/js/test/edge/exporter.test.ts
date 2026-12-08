import { afterEach, describe, expect, it } from "vitest";
import type { SpanRecord } from "../../src/core/otlp-json.js";
import { resolveSettings } from "../../src/core/settings.js";
import { exportSpans } from "../../src/edge/exporter.js";
import { startReceiver, type Receiver } from "../support/otlp-receiver.js";

// `exporter.ts` captures `globalThis.fetch` once at module load (so its own export calls are
// never themselves traced by tracer.ts's `instrumentFetch` patch); a `vi.fn()` swap of
// `globalThis.fetch` after that point would never be seen by it. A real local receiver (same
// helper the Node/tunnel suites use) proves the "nothing sent" behaviour over the network
// instead, which is honest about what actually happens rather than about what a mock recorded.

const ONE_SPAN: SpanRecord[] = [
  { traceId: "1".repeat(32), spanId: "2".repeat(16), name: "test", kind: 2, startNs: 0n, endNs: 1n, status: 0, attributes: {} },
];

describe("edge exporter: inert without configuration", () => {
  let receiver: Receiver | undefined;

  afterEach(async () => {
    await receiver?.stop();
    receiver = undefined;
  });

  it("with no AMIRACLE_INGEST_KEY and no AMIRACLE_INGEST_ENDPOINT, nothing is sent", async () => {
    receiver = await startReceiver();
    const settings = resolveSettings({});
    expect(settings.ingestEndpoint).toBeUndefined();

    await exportSpans(settings, { app: "a" }, ONE_SPAN);
    await new Promise((r) => setTimeout(r, 50));

    expect(receiver.requests).toHaveLength(0);
  });

  it("a non-loopback endpoint with no key is dropped by resolveSettings itself, so exportSpans has nothing to send to", async () => {
    const settings = resolveSettings({ AMIRACLE_INGEST_ENDPOINT: "https://ingest.example.invalid" });
    expect(settings.ingestEndpoint).toBeUndefined();
    expect(settings.warnings.some((w) => w.includes("AMIRACLE_INGEST_KEY"))).toBe(true);

    // No real network call should even be attempted; exportSpans must still resolve cleanly.
    await expect(exportSpans(settings, { app: "a" }, ONE_SPAN)).resolves.toBeUndefined();
  });

  it("fully configured, but with zero spans, nothing is sent", async () => {
    receiver = await startReceiver();
    const settings = resolveSettings({}, { ingestEndpoint: new URL(receiver.url), ingestKey: "amk_srv_" + "a".repeat(24) });

    await exportSpans(settings, { app: "a" }, []);
    await new Promise((r) => setTimeout(r, 50));

    expect(receiver.requests).toHaveLength(0);
  });

  it("fully configured with at least one span, the span is actually sent as OTLP/JSON", async () => {
    receiver = await startReceiver();
    const settings = resolveSettings({}, { ingestEndpoint: new URL(receiver.url), ingestKey: "amk_srv_" + "a".repeat(24) });

    await exportSpans(settings, { app: "a" }, ONE_SPAN);
    const reqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/v1/traces")));
    const traceReq = reqs.find((r) => r.path.includes("/v1/traces"))!;

    expect(traceReq.authorization).toBe(`Bearer ${settings.ingestKey}`);
    const body = JSON.parse(traceReq.body.toString("utf8")) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: unknown[] }> }> };
    expect(body.resourceSpans[0]!.scopeSpans[0]!.spans).toHaveLength(1);
  });
});
