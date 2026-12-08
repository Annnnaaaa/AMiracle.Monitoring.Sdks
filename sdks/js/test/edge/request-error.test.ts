import { describe, expect, it, vi } from "vitest";

// Next.js onRequestError on the edge runtime: the same route tags as on Node, and the caller's
// trace. Sentry itself is replaced: this checks what the entry hands it.
const capture = vi.fn(async () => undefined);
vi.mock("../../src/edge/sentry.js", () => ({
  buildCloudflareSentryOptions: () => undefined,
  buildVercelEdgeSentryOptions: () => ({ dsn: "https://k@errors.example/1" }),
  captureVercelEdgeException: capture,
  flushVercelEdgeSentry: async () => true,
  initVercelEdgeSentry: () => undefined,
  SPAN_ID_TAG: "otel.span_id",
  TRACE_ID_TAG: "otel.trace_id",
}));

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";

describe("captureEdgeRequestError", () => {
  it("reports with the route, the method, the anonymized path and the caller's trace", async () => {
    const { captureEdgeRequestError, startEdgeMonitoring } = await import("../../src/edge/index.js");
    const env = { SENTRY_DSN: "https://k@errors.example/1" };
    startEdgeMonitoring(env); // what register() does on the edge runtime

    const error = new Error("edge route failed");
    await captureEdgeRequestError(
      error,
      { path: "/orders/1234567?x=1", method: "GET", headers: { traceparent: `00-${TRACE}-${SPAN}-01` } },
      { routePath: "/orders/[orderId]", routeType: "route" },
      env,
    );

    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(error, TRACE, undefined, expect.any(Number), {
      "http.method": "GET",
      "url.path": "/orders/:id",
      "next.route": "/orders/[orderId]",
      "next.route_type": "route",
    });
  });
});
