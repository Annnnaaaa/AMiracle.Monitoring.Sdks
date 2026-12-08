// The Worker-under-test for logs-metrics.test.ts: console calls inside a monitored request.
import { getActiveSpan, withMonitoring } from "../../../src/edge.js";

export default withMonitoring({
  async fetch(request, _env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/background") {
      // Work the app hands to waitUntil, logging after the response has gone.
      ctx.waitUntil(new Promise((resolve) => setTimeout(resolve, 200)).then(() => console.info("late background log")));
      return new Response("accepted", { status: 202 });
    }
    if (url.pathname === "/log") {
      // pino-style: properties first, then the message; credentials planted in both.
      console.info({ marker: "edge-m1", route: "log", userPassword: "edge-pw-0001", apiKey: { toString: () => "edge-key-0002" } }, "edge log for ann@example.com");
      console.warn("plain warning", 42);
      return new Response("ok");
    }
    if (url.pathname === "/marked") {
      const span = getActiveSpan();
      span?.setAttribute("conformance.marker", "edge-mark");
      return Response.json({ traceId: span?.traceId });
    }
    return new Response("ok");
  },
});
