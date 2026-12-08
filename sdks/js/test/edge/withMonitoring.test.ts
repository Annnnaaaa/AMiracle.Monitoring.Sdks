import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startReceiver, type Receiver } from "../support/otlp-receiver.js";
import { startTestWorker, type TestWorker } from "../support/edge-worker.js";

// Runs the real worker (test/edge/fixtures/worker-handler.ts) under Miniflare/workerd -- the
// brief's own requirement ("all cases pass under workerd"), not a Node approximation of it.

const FIXTURE = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "worker-handler.ts");

interface OtlpAttributeValue {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
}
interface OtlpAttribute {
  key: string;
  value: OtlpAttributeValue;
}
interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  status: { code: number };
  attributes: OtlpAttribute[];
}
interface OtlpTracesBody {
  resourceSpans: Array<{
    resource: { attributes: OtlpAttribute[] };
    scopeSpans: Array<{ spans: OtlpSpan[] }>;
  }>;
}

function attrsToRecord(attrs: OtlpAttribute[]): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const a of attrs) {
    if (a.value.stringValue !== undefined) out[a.key] = a.value.stringValue;
    else if (a.value.intValue !== undefined) out[a.key] = Number(a.value.intValue);
    else if (a.value.doubleValue !== undefined) out[a.key] = a.value.doubleValue;
    else if (a.value.boolValue !== undefined) out[a.key] = a.value.boolValue;
  }
  return out;
}

/** Edge exports OTLP/JSON (core/otlp-json.ts), not protobuf -- a plain `JSON.parse` of the raw
 *  body is all that is needed, unlike the Node test suite's protobuf-decoding `Receiver`. */
function parseTraceBody(bodyText: string): { resource: Record<string, string | number | boolean>; spans: OtlpSpan[] } {
  const body = JSON.parse(bodyText) as OtlpTracesBody;
  const rs = body.resourceSpans[0]!;
  const spans = rs.scopeSpans.flatMap((ss) => ss.spans);
  return { resource: attrsToRecord(rs.resource.attributes), spans };
}

function traceparent(traceId: string, spanId = "0123456789abcdef"): string {
  return `00-${traceId}-${spanId}-01`;
}

/** A raw HTTP server that delays its response by `delayMs` after fully reading the body, so the
 *  "response returns before export completes" test can tell "the Worker's own response was
 *  fast" apart from "the export's own HTTP round trip happened to be fast anyway". */
interface DelayedServer {
  url: string;
  requestCount: () => number;
  /** Trace ids carried by each request's own `traceparent` header, in arrival order -- used to
   *  confirm two overlapping requests never cross-send each other's trace id downstream. */
  sawTraceIds: () => string[];
  waitForRequest(timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
}

async function startDelayedServer(delayMs: number): Promise<DelayedServer> {
  let count = 0;
  const traceIds: string[] = [];
  const waiters: Array<() => void> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const tp = req.headers["traceparent"];
      if (typeof tp === "string") {
        const match = /^00-([0-9a-f]{32})-/.exec(tp);
        if (match) traceIds.push(match[1]!);
      }
      setTimeout(() => {
        count++;
        for (const w of waiters.splice(0)) w();
        res.statusCode = 200;
        res.end("{}");
      }, delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("delayed server did not bind to a TCP port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requestCount: () => count,
    sawTraceIds: () => [...traceIds],
    waitForRequest(timeoutMs = 3000) {
      if (count > 0) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        waiters.push(resolve);
        const timer = setTimeout(() => reject(new Error("timed out waiting for the delayed server to see a request")), timeoutMs);
        timer.unref?.();
      });
    },
    stop() {
      return new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

describe("withMonitoring (Cloudflare Workers, under Miniflare/workerd)", () => {
  let receiver: Receiver | undefined;
  let worker: TestWorker | undefined;
  let allowed: Receiver | undefined;
  let blocked: Receiver | undefined;

  afterEach(async () => {
    await worker?.dispose();
    worker = undefined;
    await receiver?.stop();
    receiver = undefined;
    await allowed?.stop();
    allowed = undefined;
    await blocked?.stop();
    blocked = undefined;
  });

  it("a server span carries identity attributes and continues an incoming traceparent; an outgoing fetch becomes a client span, traceparent only on the allowed host", async () => {
    receiver = await startReceiver();
    allowed = await startReceiver();
    blocked = await startReceiver();

    const allowedHost = new URL(allowed.url).host;
    worker = await startTestWorker(FIXTURE, {
      AMIRACLE_APP: "edge-app",
      AMIRACLE_ENV: "staging",
      AMIRACLE_RELEASE: "1.2.3",
      AMIRACLE_INGEST_ENDPOINT: receiver.url,
      AMIRACLE_INGEST_KEY: "amk_srv_" + "a".repeat(24),
      AMIRACLE_TRACE_PROPAGATION: allowedHost,
      ALLOWED_TARGET: allowed.url + "/x",
      BLOCKED_TARGET: blocked.url + "/y",
    });

    const incomingTraceId = "11112222333344445555666677778888";
    const res = await worker.dispatchFetch("http://example.com/outbound", {
      headers: { traceparent: traceparent(incomingTraceId) },
    });
    expect(await res.text()).toBe("done");

    const traceReqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/v1/traces")));
    const { resource, spans } = parseTraceBody(traceReqs.find((r) => r.path.includes("/v1/traces"))!.body.toString("utf8"));

    expect(resource.app).toBe("edge-app");
    expect(resource.env).toBe("staging");
    expect(resource.release).toBe("1.2.3");
    expect(resource["deployment.environment.name"]).toBe("staging");
    expect(resource["service.version"]).toBe("1.2.3");

    const serverSpan = spans.find((s) => s.kind === 2);
    expect(serverSpan).toBeDefined();
    expect(serverSpan!.traceId).toBe(incomingTraceId);
    expect(serverSpan!.parentSpanId).toBe("0123456789abcdef"); // the incoming traceparent's own span id

    const clientSpans = spans.filter((s) => s.kind === 3);
    expect(clientSpans.length).toBeGreaterThanOrEqual(2);
    for (const span of clientSpans) expect(span.traceId).toBe(incomingTraceId);

    await allowed.waitFor((rs) => rs.length > 0);
    await blocked.waitFor((rs) => rs.length > 0);
    expect(allowed.requests[0]!.headers["traceparent"]).toBeDefined();
    expect(String(allowed.requests[0]!.headers["traceparent"])).toContain(incomingTraceId);
    expect(blocked.requests[0]!.headers["traceparent"]).toBeUndefined();
  });

  it("sends the export through ctx.waitUntil: the response returns well before a slow receiver finishes", async () => {
    const delayed = await startDelayedServer(400);
    try {
      worker = await startTestWorker(FIXTURE, {
        AMIRACLE_APP: "edge-app",
        AMIRACLE_INGEST_ENDPOINT: delayed.url,
        AMIRACLE_INGEST_KEY: "amk_srv_" + "a".repeat(24),
      });

      const start = Date.now();
      const res = await worker.dispatchFetch("http://example.com/");
      const elapsed = Date.now() - start;
      expect(await res.text()).toBe("ok");
      expect(elapsed).toBeLessThan(300); // well under the delayed server's own 400ms

      await delayed.waitForRequest(3000); // the export still lands, just not on the response's critical path
      expect(delayed.requestCount()).toBeGreaterThan(0);
    } finally {
      await delayed.stop();
    }
  });

  it("a thrown error is reported to Sentry with the trace tag; the response is still a 500", async () => {
    receiver = await startReceiver();
    worker = await startTestWorker(FIXTURE, {
      AMIRACLE_APP: "edge-app",
      AMIRACLE_INGEST_ENDPOINT: receiver.url,
      AMIRACLE_INGEST_KEY: "amk_srv_" + "a".repeat(24),
      SENTRY_DSN: `http://testkey@${new URL(receiver.url).host}/1`,
    });

    const res = await worker.dispatchFetch("http://example.com/throw");
    expect(res.status).toBe(500);

    const traceReqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/v1/traces")));
    const { spans } = parseTraceBody(traceReqs.find((r) => r.path.includes("/v1/traces"))!.body.toString("utf8"));
    const serverSpan = spans.find((s) => s.kind === 2)!;
    expect(serverSpan.status.code).toBe(2); // error

    const envelopeReqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/envelope/")));
    const envelope = receiver.parseEnvelope(envelopeReqs.find((r) => r.path.includes("/envelope/"))!);
    const eventItem = envelope.items.find((i) => (i.header as { type?: string }).type === "event");
    const event = eventItem!.payload as {
      tags?: Record<string, string>;
      contexts?: { trace?: { trace_id?: string; span_id?: string } };
      exception?: { values?: Array<{ value?: string }> };
    };
    expect(event.tags?.["otel.trace_id"]).toBe(serverSpan.traceId);
    expect(event.contexts?.trace?.trace_id).toBe(serverSpan.traceId); // review fix 7: edge gets attachTraceContext too
    expect(event.exception?.values?.[0]?.value).toContain("boom from worker");
  });

  it("Promise.all of two fetches inside one request: both client spans have the server span as parent, as siblings (review fix)", async () => {
    receiver = await startReceiver();
    const targetA = await startReceiver();
    const targetB = await startReceiver();
    try {
      worker = await startTestWorker(FIXTURE, {
        AMIRACLE_APP: "edge-app",
        AMIRACLE_INGEST_ENDPOINT: receiver.url,
        AMIRACLE_INGEST_KEY: "amk_srv_" + "a".repeat(24),
        AMIRACLE_TRACE_PROPAGATION: `${new URL(targetA.url).host},${new URL(targetB.url).host}`,
        PARALLEL_TARGET_A: targetA.url + "/a",
        PARALLEL_TARGET_B: targetB.url + "/b",
      });

      const res = await worker.dispatchFetch("http://example.com/parallel");
      expect(await res.text()).toBe("done");

      const traceReqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/v1/traces")));
      const { spans } = parseTraceBody(traceReqs.find((r) => r.path.includes("/v1/traces"))!.body.toString("utf8"));
      const serverSpan = spans.find((s) => s.kind === 2)!;
      const clientSpans = spans.filter((s) => s.kind === 3);
      expect(clientSpans).toHaveLength(2);
      for (const span of clientSpans) expect(span.parentSpanId).toBe(serverSpan.spanId);
      // Neither fetch's own span is the other's parent (the regression this guards against).
      const clientSpanIds = clientSpans.map((s) => s.spanId);
      expect(clientSpanIds[0]).not.toBe(clientSpanIds[1]);
    } finally {
      await targetA.stop();
      await targetB.stop();
    }
  });

  it("two overlapping requests get two separate traces, each with its own server span as parent and its own trace id downstream (review fix: a module-level context used to mix these up)", async () => {
    receiver = await startReceiver();
    const slow = await startDelayedServer(150);
    const slowHost = new URL(slow.url).host;
    try {
      worker = await startTestWorker(FIXTURE, {
        AMIRACLE_APP: "edge-app",
        AMIRACLE_INGEST_ENDPOINT: receiver.url,
        AMIRACLE_INGEST_KEY: "amk_srv_" + "a".repeat(24),
        AMIRACLE_TRACE_PROPAGATION: slowHost,
        SLOW_TARGET: slow.url,
      });

      const [resA, resB] = await Promise.all([
        worker.dispatchFetch("http://example.com/overlap?who=A"),
        worker.dispatchFetch("http://example.com/overlap?who=B"),
      ]);
      expect(await resA.text()).toBe("done-A");
      expect(await resB.text()).toBe("done-B");

      const traceReqs = await receiver.waitFor((rs) => rs.filter((r) => r.path.includes("/v1/traces")).length >= 2);
      const batches = traceReqs.filter((r) => r.path.includes("/v1/traces")).map((r) => parseTraceBody(r.body.toString("utf8")));

      // Each request's export is its own POST (its own context's own spans), not merged with the
      // other's -- the review's core complaint.
      expect(batches).toHaveLength(2);
      for (const batch of batches) {
        const serverSpan = batch.spans.find((s) => s.kind === 2)!;
        const clientSpan = batch.spans.find((s) => s.kind === 3)!;
        expect(serverSpan).toBeDefined();
        expect(clientSpan).toBeDefined();
        expect(clientSpan.traceId).toBe(serverSpan.traceId); // same trace within one batch
        expect(clientSpan.parentSpanId).toBe(serverSpan.spanId); // client is the server span's child
      }
      const traceIds = batches.map((b) => b.spans.find((s) => s.kind === 2)!.traceId);
      expect(traceIds[0]).not.toBe(traceIds[1]); // two different traces, not one mixed trace

      // Downstream, each request's own traceparent carries its own trace id -- never the other's.
      await slow.waitForRequest();
      expect(slow.sawTraceIds().sort()).toEqual([...traceIds].sort());
    } finally {
      await slow.stop();
    }
  });

  it("a thrown error produces exactly the same outcome as an unwrapped worker (re-thrown, not swallowed into a synthetic response)", async () => {
    worker = await startTestWorker(FIXTURE, { AMIRACLE_APP: "edge-app" });
    const wrapped = await worker.dispatchFetch("http://example.com/throw");
    const wrappedStatus = wrapped.status;
    // Read immediately: a Response from a disposed-and-replaced Miniflare instance's body stream
    // has been observed to become unreadable later in this test once a second instance starts.
    const wrappedBody = await wrapped.text();

    const plainPath = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "plain-throwing-worker.ts");
    const plainWorker = await startTestWorker(plainPath, {});
    try {
      const unwrapped = await plainWorker.dispatchFetch("http://example.com/throw");
      const unwrappedStatus = unwrapped.status;
      const unwrappedBody = await unwrapped.text();

      expect(wrappedStatus).toBe(unwrappedStatus);
      // Not exact body equality: Miniflare's dev error renderer includes a stack trace whose
      // file/line differs between the two fixture files. Both bodies come from the same
      // uncaught-exception rendering path (the thing this test actually proves), which is enough
      // to check by the error message both share.
      expect(wrappedBody).toContain("boom from worker");
      expect(unwrappedBody).toContain("boom from worker");
      expect(wrappedBody.startsWith("Error: boom from worker")).toBe(unwrappedBody.startsWith("Error: boom from worker"));
    } finally {
      await plainWorker.dispose();
    }
  });

  it("a handler that returns its own 500 is passed through unchanged", async () => {
    const handlesOwn500Path = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "own-500-worker.ts");
    worker = await startTestWorker(handlesOwn500Path, { AMIRACLE_APP: "edge-app" });
    const res = await worker.dispatchFetch("http://example.com/");
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("app's own 500 body");
  });

  it("with no ingest key/endpoint and no DSN, the worker still responds correctly (inert, never throws into the app)", async () => {
    worker = await startTestWorker(FIXTURE, { AMIRACLE_APP: "edge-app" });

    const ok = await worker.dispatchFetch("http://example.com/");
    expect(await ok.text()).toBe("ok");

    const errored = await worker.dispatchFetch("http://example.com/throw");
    expect(errored.status).toBe(500);
  });

  it("logs the inert reason once (no key/endpoint, no DSN) -- global constraints: 'one startup line says why'", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      worker = await startTestWorker(FIXTURE, { AMIRACLE_APP: "edge-app" });
      await worker.dispatchFetch("http://example.com/");

      const lines = logSpy.mock.calls.map((call) => call.join(" "));
      expect(lines.some((l) => l.includes("withMonitoring") && l.includes("telemetry is not exported"))).toBe(true);
      // Never the key, even though none was given here -- this is really checking the message
      // shape stays safe, the same assertion node/index.ts's own startup-line test makes.
      expect(lines.join("\n")).not.toContain("AMIRACLE_INGEST_KEY=");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("a bad AMIRACLE_INGEST_ENDPOINT logs a warning (global constraints: 'a bad setting is a warning')", async () => {
    // Miniflare routes a Worker's `console.warn` through its own logger, which calls the host's
    // `console.error` rather than `console.warn` (confirmed directly: a `console.warn` spy alone
    // observes nothing here, even though the line visibly appears in this test's own stderr).
    const chunks: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      chunks.push(args.join(" "));
    });
    try {
      worker = await startTestWorker(FIXTURE, { AMIRACLE_APP: "edge-app", AMIRACLE_INGEST_ENDPOINT: "not-a-url" });
      await worker.dispatchFetch("http://example.com/");

      const output = chunks.join("\n");
      expect(output).toContain("withMonitoring");
      expect(output).toContain("AMIRACLE_INGEST_ENDPOINT");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("settings come from the env binding, not process.env", async () => {
    receiver = await startReceiver();
    const previous = process.env.AMIRACLE_APP;
    process.env.AMIRACLE_APP = "node-process-app"; // must never be read by a Worker
    try {
      worker = await startTestWorker(FIXTURE, {
        AMIRACLE_APP: "env-binding-app",
        AMIRACLE_INGEST_ENDPOINT: receiver.url,
        AMIRACLE_INGEST_KEY: "amk_srv_" + "a".repeat(24),
      });

      await worker.dispatchFetch("http://example.com/");
      const traceReqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/v1/traces")));
      const { resource } = parseTraceBody(traceReqs.find((r) => r.path.includes("/v1/traces"))!.body.toString("utf8"));
      expect(resource.app).toBe("env-binding-app");
    } finally {
      if (previous === undefined) delete process.env.AMIRACLE_APP;
      else process.env.AMIRACLE_APP = previous;
    }
  });
});
