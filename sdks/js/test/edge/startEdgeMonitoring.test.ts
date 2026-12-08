import { afterEach, describe, expect, it, vi } from "vitest";
import { resetEdgeSentryForTests, startEdgeMonitoring } from "../../src/edge/index.js";
import { DEFAULT_MAX_BUFFERED_SPANS, resetFetchInstrumentationForTests } from "../../src/edge/tracer.js";
import { startReceiver, type Receiver } from "../support/otlp-receiver.js";

// `startEdgeMonitoring` targets Vercel Edge Functions / Next.js middleware: a V8-isolate runtime
// with the same Web platform surface (fetch, URL, Request/Response, crypto.getRandomValues) this
// package's edge code already relies on, which plain Node/Vitest already provides -- unlike
// `withMonitoring` (Cloudflare Workers), this entry point has no `ExportedHandler`/`ctx` for
// Miniflare to drive, so there is nothing workerd-specific to prove here.

function ingestKey(): string {
  return "amk_srv_" + "a".repeat(24);
}

describe("startEdgeMonitoring", () => {
  let receiver: Receiver | undefined;

  afterEach(async () => {
    resetFetchInstrumentationForTests();
    resetEdgeSentryForTests();
    await receiver?.stop();
    receiver = undefined;
  });

  it("span() runs the function, records a span, and returns its result", async () => {
    receiver = await startReceiver();
    const handle = startEdgeMonitoring({
      AMIRACLE_APP: "mw-app",
      AMIRACLE_INGEST_ENDPOINT: receiver.url,
      AMIRACLE_INGEST_KEY: ingestKey(),
    });

    const result = await handle.span("work", async () => 42);
    expect(result).toBe(42);

    await handle.flush();
    const reqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/v1/traces")));
    const body = JSON.parse(reqs.find((r) => r.path.includes("/v1/traces"))!.body.toString("utf8")) as {
      resourceSpans: Array<{ resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> }; scopeSpans: Array<{ spans: Array<{ name: string }> }> }>;
    };
    expect(body.resourceSpans[0]!.scopeSpans[0]!.spans.some((s) => s.name === "work")).toBe(true);
    const appAttr = body.resourceSpans[0]!.resource.attributes.find((a) => a.key === "app");
    expect(appAttr?.value.stringValue).toBe("mw-app");
  });

  it("span() rethrows the caller's error after recording it as an error span", async () => {
    const handle = startEdgeMonitoring({ AMIRACLE_APP: "mw-app" });
    await expect(
      handle.span("failing", async () => {
        throw new Error("middleware boom");
      }),
    ).rejects.toThrow("middleware boom");
  });

  it("a thrown error inside span() is reported to Sentry with the trace tag", async () => {
    receiver = await startReceiver();
    const dsn = `http://testkey@${new URL(receiver.url).host}/1`;
    const handle = startEdgeMonitoring({ AMIRACLE_APP: "mw-app", SENTRY_DSN: dsn });

    await expect(
      handle.span("failing", async () => {
        throw new Error("middleware boom");
      }),
    ).rejects.toThrow("middleware boom");

    const reqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/envelope/")));
    const envelope = receiver.parseEnvelope(reqs.find((r) => r.path.includes("/envelope/"))!);
    const eventItem = envelope.items.find((i) => (i.header as { type?: string }).type === "event");
    const event = eventItem!.payload as { tags?: Record<string, string>; contexts?: { trace?: { trace_id?: string } } };
    expect(event.tags?.["otel.trace_id"]).toBeDefined();
    expect(event.contexts?.trace?.trace_id).toBe(event.tags?.["otel.trace_id"]); // review fix 7: edge gets attachTraceContext too
  });

  it("with no key and no endpoint, flush() resolves cleanly and sends nothing", async () => {
    receiver = await startReceiver();
    const handle = startEdgeMonitoring({ AMIRACLE_APP: "mw-app" });
    await handle.span("work", async () => undefined);
    await handle.flush();
    await new Promise((r) => setTimeout(r, 30));
    expect(receiver.requests).toHaveLength(0);
  });

  it("AMIRACLE_ENABLED=false makes span() a passthrough and flush() a no-op", async () => {
    receiver = await startReceiver();
    const handle = startEdgeMonitoring({
      AMIRACLE_APP: "mw-app",
      AMIRACLE_ENABLED: "false",
      AMIRACLE_INGEST_ENDPOINT: receiver.url,
      AMIRACLE_INGEST_KEY: ingestKey(),
    });

    const result = await handle.span("work", async () => 7);
    expect(result).toBe(7);
    await handle.flush();
    await new Promise((r) => setTimeout(r, 30));

    expect(receiver.requests).toHaveLength(0);
  });

  it("flush() does not re-send spans already flushed by an earlier call", async () => {
    receiver = await startReceiver();
    const handle = startEdgeMonitoring({ AMIRACLE_APP: "mw-app", AMIRACLE_INGEST_ENDPOINT: receiver.url, AMIRACLE_INGEST_KEY: ingestKey() });
    await handle.span("first", async () => undefined);
    await handle.flush();
    await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/v1/traces")));

    await handle.flush(); // nothing new since the last flush
    await new Promise((r) => setTimeout(r, 30));
    const traceReqs = receiver.requests.filter((r) => r.path.includes("/v1/traces"));
    expect(traceReqs).toHaveLength(1);
  });

  it("two interleaved handles each flush only their own spans (review fix: a shared module-level context used to mix these up)", async () => {
    receiver = await startReceiver();
    const handleA = startEdgeMonitoring({ AMIRACLE_APP: "mw-app-a", AMIRACLE_INGEST_ENDPOINT: receiver.url, AMIRACLE_INGEST_KEY: ingestKey() });
    const handleB = startEdgeMonitoring({ AMIRACLE_APP: "mw-app-b", AMIRACLE_INGEST_ENDPOINT: receiver.url, AMIRACLE_INGEST_KEY: ingestKey() });

    // Interleave: start A's span, then B's, awaiting inside each so their execution overlaps.
    const [resultA] = await Promise.all([
      handleA.span("work-a", async () => {
        await new Promise((r) => setTimeout(r, 15));
        return "a";
      }),
      handleB.span("work-b", async () => {
        await new Promise((r) => setTimeout(r, 5));
        return "b";
      }),
    ]);
    expect(resultA).toBe("a");

    await handleA.flush();
    const reqsAfterA = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/v1/traces")));
    const batchA = JSON.parse(reqsAfterA.find((r) => r.path.includes("/v1/traces"))!.body.toString("utf8")) as TraceBody;
    expect(batchA.resourceSpans[0]!.scopeSpans[0]!.spans.map((s) => s.name)).toEqual(["work-a"]);
    const appAttrA = batchA.resourceSpans[0]!.resource.attributes.find((a) => a.key === "app");
    expect(appAttrA?.value.stringValue).toBe("mw-app-a");

    await handleB.flush();
    const reqsAfterB = await receiver.waitFor((rs) => rs.filter((r) => r.path.includes("/v1/traces")).length >= 2);
    const traceBatches = reqsAfterB.filter((r) => r.path.includes("/v1/traces"));
    const batchB = JSON.parse(traceBatches[1]!.body.toString("utf8")) as TraceBody;
    expect(batchB.resourceSpans[0]!.scopeSpans[0]!.spans.map((s) => s.name)).toEqual(["work-b"]);
    const appAttrB = batchB.resourceSpans[0]!.resource.attributes.find((a) => a.key === "app");
    expect(appAttrB?.value.stringValue).toBe("mw-app-b");
  });

  it("a handle that never flushes stops growing at the span cap (bounded, drops new, spec A7)", async () => {
    receiver = await startReceiver();
    const handle = startEdgeMonitoring({ AMIRACLE_APP: "mw-app", AMIRACLE_INGEST_ENDPOINT: receiver.url, AMIRACLE_INGEST_KEY: ingestKey() });
    // No direct accessor for the buffered count from outside the handle; flush() -- called only
    // once, at the end -- tells us how many were actually sent, which must not exceed the cap
    // even though far more than that were started first.
    for (let i = 0; i < DEFAULT_MAX_BUFFERED_SPANS + 20; i++) {
      await handle.span(`span-${i}`, async () => undefined);
    }
    await handle.flush();
    const reqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/v1/traces")));
    const batch = JSON.parse(reqs.find((r) => r.path.includes("/v1/traces"))!.body.toString("utf8")) as TraceBody;
    expect(batch.resourceSpans[0]!.scopeSpans[0]!.spans.length).toBeLessThanOrEqual(DEFAULT_MAX_BUFFERED_SPANS);
  });

  it("a request with an incoming traceparent is continued: the span's trace id matches it", async () => {
    receiver = await startReceiver();
    const incomingTraceId = "11112222333344445555666677778888";
    const request = new Request("https://app.example/middleware", {
      headers: { traceparent: `00-${incomingTraceId}-1111222233334444-01` },
    });
    const handle = startEdgeMonitoring(
      { AMIRACLE_APP: "mw-app", AMIRACLE_INGEST_ENDPOINT: receiver.url, AMIRACLE_INGEST_KEY: ingestKey() },
      request,
    );

    await handle.span("work", async () => undefined);
    await handle.flush();

    const reqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/v1/traces")));
    const batch = JSON.parse(reqs.find((r) => r.path.includes("/v1/traces"))!.body.toString("utf8")) as TraceBody;
    const span = batch.resourceSpans[0]!.scopeSpans[0]!.spans[0]! as unknown as { traceId: string; parentSpanId?: string };
    expect(span.traceId).toBe(incomingTraceId);
    expect(span.parentSpanId).toBe("1111222233334444");
  });

  it("two concurrent handle.span() calls on one handle are siblings, not nested (review fix)", async () => {
    receiver = await startReceiver();
    const handle = startEdgeMonitoring({ AMIRACLE_APP: "mw-app", AMIRACLE_INGEST_ENDPOINT: receiver.url, AMIRACLE_INGEST_KEY: ingestKey() });

    await Promise.all([
      handle.span("span-a", async () => {
        await new Promise((r) => setTimeout(r, 10));
      }),
      handle.span("span-b", async () => {
        await new Promise((r) => setTimeout(r, 1));
      }),
    ]);
    await handle.flush();

    const reqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/v1/traces")));
    const batch = JSON.parse(reqs.find((r) => r.path.includes("/v1/traces"))!.body.toString("utf8")) as TraceBody;
    const spans = batch.resourceSpans[0]!.scopeSpans[0]!.spans as unknown as Array<{ name: string; spanId: string; parentSpanId?: string }>;
    const spanA = spans.find((s) => s.name === "span-a")!;
    const spanB = spans.find((s) => s.name === "span-b")!;
    expect(spanA.parentSpanId).toBe(spanB.parentSpanId); // same parent (undefined/root here), not each other
    expect(spanA.parentSpanId).not.toBe(spanA.spanId);
    expect(spanB.parentSpanId).not.toBe(spanB.spanId);
    expect(spanA.spanId).not.toBe(spanB.spanId);
  });

  it("an error thrown inside one of two concurrent spans is tagged with that span's own id, not the other's (review fix)", async () => {
    receiver = await startReceiver();
    const dsn = `http://testkey@${new URL(receiver.url).host}/1`;
    const handle = startEdgeMonitoring({
      AMIRACLE_APP: "mw-app",
      AMIRACLE_INGEST_ENDPOINT: receiver.url,
      AMIRACLE_INGEST_KEY: ingestKey(),
      SENTRY_DSN: dsn,
    });

    const results = await Promise.allSettled([
      handle.span("ok-span", async () => {
        await new Promise((r) => setTimeout(r, 10));
        return "ok";
      }),
      handle.span("failing-span", async () => {
        await new Promise((r) => setTimeout(r, 1));
        throw new Error("boom in the failing span");
      }),
    ]);
    expect(results[0]!.status).toBe("fulfilled");
    expect(results[1]!.status).toBe("rejected");

    await handle.flush();
    const traceReqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/v1/traces")));
    const batch = JSON.parse(traceReqs.find((r) => r.path.includes("/v1/traces"))!.body.toString("utf8")) as TraceBody;
    const spans = batch.resourceSpans[0]!.scopeSpans[0]!.spans as unknown as Array<{ name: string; spanId: string }>;
    const okSpanId = spans.find((s) => s.name === "ok-span")!.spanId;
    const failingSpanId = spans.find((s) => s.name === "failing-span")!.spanId;
    expect(okSpanId).not.toBe(failingSpanId);

    const envelopeReqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/envelope/")));
    const envelope = receiver.parseEnvelope(envelopeReqs.find((r) => r.path.includes("/envelope/"))!);
    const eventItem = envelope.items.find((i) => (i.header as { type?: string }).type === "event");
    const event = eventItem!.payload as { tags?: Record<string, string>; exception?: { values?: Array<{ value?: string }> } };
    expect(event.exception?.values?.[0]?.value).toContain("boom in the failing span");
    // The regression this guards against: the tag coming from whichever span happened to be
    // ambient last (e.g. the OK one), not the one that actually failed.
    expect(event.tags?.["otel.span_id"]).toBe(failingSpanId);
    expect(event.tags?.["otel.span_id"]).not.toBe(okSpanId);
  });

  it("logs the inert reason once (no key/endpoint, no DSN) -- global constraints: 'one startup line says why'", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      startEdgeMonitoring({ AMIRACLE_APP: "mw-app" });
      const lines = logSpy.mock.calls.map((call) => call.join(" "));
      expect(lines.some((l) => l.includes("startEdgeMonitoring") && l.includes("telemetry is not exported"))).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("a bad AMIRACLE_INGEST_ENDPOINT logs a warning (global constraints: 'a bad setting is a warning')", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      startEdgeMonitoring({ AMIRACLE_APP: "mw-app", AMIRACLE_INGEST_ENDPOINT: "not-a-url" });
      const lines = warnSpy.mock.calls.map((call) => call.join(" "));
      expect(lines.some((l) => l.includes("startEdgeMonitoring") && l.includes("AMIRACLE_INGEST_ENDPOINT"))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

interface TraceBody {
  resourceSpans: Array<{
    resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> };
    scopeSpans: Array<{ spans: Array<{ name: string }> }>;
  }>;
}
