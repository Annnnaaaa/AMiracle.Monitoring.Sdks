import { afterEach, describe, expect, it } from "vitest";
import { captureRequestError, startMonitoring, type MonitoringHandle } from "../../src/node/index.js";
import { startReceiver, type Receiver } from "../support/otlp-receiver.js";

// Next.js catches errors thrown in route handlers, server components and server actions itself;
// they reach a monitoring package only through instrumentation.ts's onRequestError hook, which
// @annnnaaaa/monitoring/next forwards here on the Node.js runtime.

let receiver: Receiver | undefined;
let handle: MonitoringHandle | undefined;

afterEach(async () => {
  await handle?.shutdown();
  handle = undefined;
  await receiver?.stop();
  receiver = undefined;
});

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";
// Built at run time: Sentry attaches the source lines around a stack frame, and a literal next to
// the call would show up in the event as test code, not as a leak from the request.
const EMAIL = ["ann", "example.com"].join("@");
const PATH = `/orders/1234567?email=${EMAIL}`;
const COOKIE = ["session", "c00k1e"].join("=");

describe("captureRequestError (Next.js onRequestError, Node.js runtime)", () => {
  it("reports the error once, tagged with the route, the anonymized path and the request's trace", async () => {
    receiver = await startReceiver();
    const port = Number(new URL(receiver.url).port);
    handle = startMonitoring({ sentryDsn: `http://testpublickey@127.0.0.1:${port}/1`, exportTimeoutMs: 2000 });

    await captureRequestError(
      new Error("route failed"),
      { path: PATH, method: "POST", headers: { traceparent: `00-${TRACE}-${SPAN}-01`, cookie: COOKIE } },
      { routerKind: "App Router", routePath: "/orders/[orderId]", routeType: "route" },
    );

    await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/envelope") && r.body.includes('"type":"event"')));
    const events = receiver.requests.filter((r) => r.path.includes("/envelope") && r.body.includes('"type":"event"'));
    expect(events).toHaveLength(1);
    const event = receiver.parseEnvelope(events[0]!).items.find((i) => i.header["type"] === "event")!.payload as {
      tags?: Record<string, string>;
      exception?: { values?: { value?: string }[] };
    };
    expect(event.exception?.values?.[0]?.value).toBe("route failed");
    expect(event.tags?.["otel.trace_id"]).toBe(TRACE);
    // The incoming span id is the caller's span, not one of this server's: it is not claimed.
    expect(event.tags?.["otel.span_id"]).not.toBe(SPAN);
    expect(event.tags?.["next.route"]).toBe("/orders/[orderId]");
    expect(event.tags?.["next.route_type"]).toBe("route");
    expect(event.tags?.["http.method"]).toBe("POST");
    expect(event.tags?.["url.path"]).toBe("/orders/:id");
    expect(JSON.stringify(event)).not.toContain(EMAIL);
    expect(JSON.stringify(event)).not.toContain(COOKIE);
  });

  it("does nothing, and never throws, when monitoring was not started or has no DSN", async () => {
    await expect(captureRequestError(new Error("x"), { path: "/", method: "GET", headers: {} }, {})).resolves.toBeUndefined();
  });
});

describe("captureError (an error the app handled itself, such as Express's 500)", () => {
  it("reports it with the active span's trace", async () => {
    const { captureError } = await import("../../src/node/index.js");
    const { trace } = await import("@opentelemetry/api");
    receiver = await startReceiver();
    const port = Number(new URL(receiver.url).port);
    handle = startMonitoring({ sentryDsn: `http://testpublickey@127.0.0.1:${port}/1`, ingestEndpoint: new URL(receiver.url), ingestKey: "amk_srv_" + "e".repeat(24), exportTimeoutMs: 2000 });

    let traceId = "";
    trace.getTracer("app").startActiveSpan("GET /fail", (span) => {
      traceId = span.spanContext().traceId;
      captureError(new Error("handled failure"));
      span.end();
    });
    await handle.flush();

    await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/envelope") && r.body.includes("handled failure")));
    const req = receiver.requests.find((r) => r.path.includes("/envelope") && r.body.includes("handled failure"))!;
    const event = receiver.parseEnvelope(req).items.find((i) => i.header["type"] === "event")!.payload as { contexts?: { trace?: { trace_id?: string } } };
    expect(event.contexts?.trace?.trace_id).toBe(traceId);
  });

  it("does nothing, and never throws, without a started SDK", async () => {
    const { captureError } = await import("../../src/node/index.js");
    expect(() => captureError(new Error("x"))).not.toThrow();
  });
});

describe("source context", () => {
  it("is not sent: the lines around a frame can hold credentials written in the code", async () => {
    const { captureError } = await import("../../src/node/index.js");
    receiver = await startReceiver();
    const port = Number(new URL(receiver.url).port);
    handle = startMonitoring({ sentryDsn: `http://testpublickey@127.0.0.1:${port}/1`, exportTimeoutMs: 2000 });

    const hardCoded = "source-line-secret-0008"; // on a line next to the capture
    captureError(new Error("with source nearby"));
    await handle.flush();

    await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/envelope") && r.body.includes("with source nearby")));
    const body = String(receiver.requests.find((r) => r.path.includes("/envelope") && r.body.includes("with source nearby"))!.body);
    expect(body).not.toContain(hardCoded);
    expect(body).not.toContain("context_line");
  });
});
