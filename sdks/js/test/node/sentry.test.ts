import type { Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import * as Sentry from "@sentry/node";
import { afterEach, describe, expect, it } from "vitest";
import { startMonitoring, type MonitoringHandle } from "../../src/node/index.js";
import { scrubRequest } from "../../src/node/sentry.js";
import { startReceiver, type Receiver } from "../support/otlp-receiver.js";

// Shared by the live-pipeline test below and the mutation-evidence test next to it, so both
// provably check the same thing (controller ruling R7): the real SAFE_HEADERS allow-list must
// make this pass, and a deliberately permissive allow-list must make it fail.
function assertNoLeakedHeaders(headerKeys: string[]): void {
  expect(headerKeys).not.toContain("cookie");
  expect(headerKeys).not.toContain("authorization");
  expect(headerKeys).not.toContain("x-forwarded-for");
}

// See tracing.test.ts: vitest/vite-node's module loader does not route a dynamic
// `import("node:http")`/`import("pino")` through Node's real module resolution, so the hooks
// startMonitoring() installs (otel.ts's installEsmLoaderHook, sentry.ts's breadcrumb
// instrumentation) never see them; `createRequire` reaches Node's actual `require`.
const nodeRequire = createRequire(import.meta.url);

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
});

function ingestKey(suffix: string): string {
  return "amk_srv_" + suffix.repeat(24).slice(0, 24);
}

describe("startMonitoring (Node): Sentry scrubbing", () => {
  it("tags the envelope with otel.trace_id, strips cookie/authorization/x-forwarded-for, and masks a password query value", async () => {
    receiver = await startReceiver();
    const port = Number(new URL(receiver.url).port);

    handle = startMonitoring({
      ingestEndpoint: new URL(receiver.url),
      ingestKey: ingestKey("g"),
      sentryDsn: `http://testpublickey@127.0.0.1:${port}/1`,
      exportTimeoutMs: 2000,
    });

    const http = nodeRequire("http") as typeof import("node:http");
    server = http.createServer((_req, res) => {
      try {
        throw new Error("boom");
      } catch (err) {
        // No request data is passed explicitly: otel.ts's requestHook already stashed this
        // request's headers against the active (server) span, and sentry.ts's beforeSend
        // reads them back from there -- the same path a plain node:http app would exercise.
        Sentry.captureException(err);
      }
      res.end("ok");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const serverPort = (server.address() as AddressInfo).port;

    await fetch(`http://127.0.0.1:${serverPort}/login?password=super-secret-1`, {
      headers: {
        cookie: "session=abc123",
        authorization: "Bearer should-not-leak",
        "x-forwarded-for": "203.0.113.7",
      },
    });

    await handle.flush();

    // Sentry may send the error event and its session/client-report telemetry as separate
    // envelope POSTs; wait for one whose body actually contains an "event" item rather than
    // just the first /envelope request to arrive.
    await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/envelope") && r.body.includes('"type":"event"')));
    const envelopeReq = receiver.requests.find((r) => r.path.includes("/envelope") && r.body.includes('"type":"event"'))!;
    const envelope = receiver.parseEnvelope(envelopeReq);
    const eventItem = envelope.items.find((item) => item.header["type"] === "event");
    expect(eventItem).toBeDefined();
    const event = eventItem!.payload as {
      tags?: Record<string, unknown>;
      request?: { headers?: Record<string, unknown>; url?: string; query_string?: unknown };
    };

    expect(typeof event.tags?.["otel.trace_id"]).toBe("string");
    expect((event.tags!["otel.trace_id"] as string).length).toBe(32);

    const headerKeys = Object.keys(event.request?.headers ?? {}).map((k) => k.toLowerCase());
    assertNoLeakedHeaders(headerKeys);

    const serialized = JSON.stringify(event.request ?? {});
    expect(serialized).not.toContain("super-secret-1");
    expect(serialized).toContain("****");
  });

  it("mutation evidence: the header allow-list is load-bearing -- a permissive one lets cookie/authorization/x-forwarded-for through", () => {
    // No live server, no otel span: scrubRequest's allow-list filtering does not depend on
    // either, so this exercises it directly and fast (controller ruling R7). The real call
    // (scrubEvent, above) always passes SAFE_HEADERS; this is the only caller that passes
    // something else, and only to prove the parameter is load-bearing.
    const leakingHeaders = {
      cookie: "session=abc123",
      authorization: "Bearer should-not-leak",
      "x-forwarded-for": "203.0.113.7",
      "user-agent": "node",
    };
    const permissiveAllowList = new Set(Object.keys(leakingHeaders));

    const event: Sentry.ErrorEvent = { type: undefined, request: { headers: { ...leakingHeaders } } };
    scrubRequest(event, undefined, permissiveAllowList);

    const headerKeys = Object.keys(event.request?.headers ?? {}).map((k) => k.toLowerCase());
    expect(() => assertNoLeakedHeaders(headerKeys)).toThrow();
  });

  it("the real SAFE_HEADERS default keeps the same leak out, via the same assertion", () => {
    // Same inputs and the same assertion as the mutation-evidence test above, but through
    // scrubRequest's default parameter (the real allow-list) instead of a permissive one.
    const leakingHeaders = {
      cookie: "session=abc123",
      authorization: "Bearer should-not-leak",
      "x-forwarded-for": "203.0.113.7",
      "user-agent": "node",
    };

    const event: Sentry.ErrorEvent = { type: undefined, request: { headers: { ...leakingHeaders } } };
    scrubRequest(event, undefined);

    const headerKeys = Object.keys(event.request?.headers ?? {}).map((k) => k.toLowerCase());
    assertNoLeakedHeaders(headerKeys);
  });

  it("masks a credential-named value in a pino breadcrumb", async () => {
    receiver = await startReceiver();
    const port = Number(new URL(receiver.url).port);

    handle = startMonitoring({
      sentryDsn: `http://testpublickey@127.0.0.1:${port}/1`,
      exportTimeoutMs: 2000,
    });

    const pino = nodeRequire("pino") as (...args: unknown[]) => Record<string, unknown>;
    const logger = pino({}, { write: () => {} });
    (logger.info as (template: string, ...values: unknown[]) => void)("pw {UserPassword}", "x9-secret");

    try {
      throw new Error("after logging");
    } catch (err) {
      Sentry.captureException(err);
    }

    await handle.flush();

    const envelopeReqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/envelope")));
    const envelopeReq = envelopeReqs.find((r) => r.path.includes("/envelope"))!;
    const envelope = receiver.parseEnvelope(envelopeReq);
    const eventItem = envelope.items.find((item) => item.header["type"] === "event");
    const event = eventItem!.payload as { breadcrumbs?: Array<{ message?: string; category?: string }> };

    const pinoBreadcrumb = event.breadcrumbs?.find((b) => b.category === "pino");
    expect(pinoBreadcrumb).toBeDefined();
    expect(pinoBreadcrumb!.message).not.toContain("x9-secret");
    expect(pinoBreadcrumb!.message).toContain("****");
  });
  it("console.log of a 1 MB Buffer and a 200,000-item array returns fast and leaves a small breadcrumb (C1)", async () => {
    receiver = await startReceiver();
    const port = Number(new URL(receiver.url).port);
    handle = startMonitoring({ sentryDsn: `http://testpublickey@127.0.0.1:${port}/1`, exportTimeoutMs: 2000 });

    const big = Buffer.alloc(1024 * 1024, 7);
    const hugeArray = Array.from({ length: 200_000 }, (_, i) => i);
    const started = performance.now();
    console.log("buffer", big, hugeArray, { password: "console-pw-1", mail: "ann@example.com" });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(50);

    Sentry.captureException(new Error("after big logs"));
    await handle.flush();
    const envelopeReqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/envelope") && r.body.includes('"type":"event"')));
    const req = envelopeReqs.find((r) => r.path.includes("/envelope") && r.body.includes('"type":"event"'))!;
    const event = receiver.parseEnvelope(req).items.find((i) => i.header["type"] === "event")!.payload as { breadcrumbs?: unknown[] };
    const text = JSON.stringify(event.breadcrumbs ?? []);
    expect(text).toContain("[binary 1048576 bytes]");
    expect(text).not.toContain("console-pw-1");
    expect(text).not.toContain("ann@example.com");
    expect(text.length).toBeLessThan(8 * 1024);
  });
});
