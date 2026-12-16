import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSettings, type Settings } from "../../src/core/settings.js";
import { amiracleTunnel, resolveExpressIp, type ExpressLikeRequest, type ExpressLikeResponse } from "../../src/tunnel/express.js";
import { isRateLimited, RateLimiter } from "../../src/tunnel/guards.js";
import type { TunnelKind, TunnelOptions } from "../../src/tunnel/index.js";
import { createTunnelRoute, POST, type NextTunnelRouteContext } from "../../src/tunnel/next.js";
import { handleWorkerTunnel } from "../../src/tunnel/worker.js";

/**
 * A minimal, fully in-memory double for Express's req/res, used only for the time-bound
 * oversized-body tests below: it lets a test drive the exact byte-by-byte and timing sequence
 * (a slow client, a stalled one) that a real socket would make slow and somewhat non-deterministic
 * to set up, while still exercising `amiracleTunnel`'s real `readCapped`/`respondAndClose` logic
 * through the same `ExpressLikeRequest`/`ExpressLikeResponse` structural contract a real Express
 * app satisfies.
 */
class FakeExpressRequest extends EventEmitter implements ExpressLikeRequest {
  method = "POST";
  url = "/_m/t";
  originalUrl = "/_m/t";
  params: Record<string, string | undefined> = { kind: "t" };
  destroyed = false;

  constructor(public headers: Record<string, string | string[] | undefined>) {
    super();
  }

  resume(): unknown {
    return this;
  }

  destroy(): unknown {
    this.destroyed = true;
    return this;
  }
}

class FakeExpressResponse extends EventEmitter implements ExpressLikeResponse {
  statusCode: number | undefined;
  ended = false;
  readonly responseHeaders: Record<string, string> = {};

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  end(): void {
    this.ended = true;
    // Node emits "finish" asynchronously once the response has actually flushed; a same-tick
    // emit here would let respondAndClose's ordering logic go untested.
    queueMicrotask(() => this.emit("finish"));
  }

  setHeader(name: string, value: string): unknown {
    this.responseHeaders[name.toLowerCase()] = value;
    return this;
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

function ingestKey(): string {
  return "amk_srv_" + "a".repeat(24);
}

function stubSettings(overrides: Partial<Settings> = {}): Settings {
  return resolveSettings(
    {},
    {
      defaultApp: "test-app",
      ingestEndpoint: new URL("http://127.0.0.1:1"),
      ingestKey: ingestKey(),
      sentryDsn: "http://testkey@127.0.0.1:1/1",
      umamiUrl: new URL("http://127.0.0.1:1"),
      umamiWebsiteId: "website-id",
      ...overrides,
    },
  );
}

const APP_ORIGIN = "https://app.example";

/** One request body per kind, each the shape handleTunnel's forwarders expect. */
function bodyFor(kind: "t" | "l" | "e" | "a"): { body: BodyInit; contentType: string; expectedUrlSubstring: string } {
  switch (kind) {
    case "t":
      return { body: new Uint8Array([1]), contentType: "application/x-protobuf", expectedUrlSubstring: "/v1/traces" };
    case "l":
      return { body: new Uint8Array([1]), contentType: "application/x-protobuf", expectedUrlSubstring: "/v1/logs" };
    case "e":
      return {
        body: `${JSON.stringify({ event_id: "abc" })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify({})}\n`,
        contentType: "application/x-sentry-envelope",
        expectedUrlSubstring: "/api/1/envelope/",
      };
    case "a":
      return {
        body: JSON.stringify({ type: "event", payload: {} }),
        contentType: "application/json",
        expectedUrlSubstring: "/api/send",
      };
  }
}

const KINDS: Array<"t" | "l" | "e" | "a"> = ["t", "l", "e", "a"];

describe("adapters: next.js route handler", () => {
  it.each(KINDS)("POST forwards kind '%s' to its destination", async (kind) => {
    const settings = stubSettings();
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 200 }));
    const { body, contentType, expectedUrlSubstring } = bodyFor(kind);

    const request = new Request(`${APP_ORIGIN}/_m/${kind}`, {
      method: "POST",
      headers: { origin: APP_ORIGIN, "content-type": contentType },
      body,
    });

    const response = await POST(request, { params: Promise.resolve({ kind }) }, { settings, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(response.status).toBe(204);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]![0])).toContain(expectedUrlSubstring);
  });

  it("also accepts params given directly (pre-Next.js-16 shape, not a Promise)", async () => {
    const settings = stubSettings();
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 200 }));
    const request = new Request(`${APP_ORIGIN}/_m/t`, {
      method: "POST",
      headers: { origin: APP_ORIGIN },
      body: new Uint8Array([1]),
    });

    // Cast, not the public `NextTunnelRouteContext` type directly: that type now only admits a
    // Promise (Task 6 review -- Next.js 16's own generated route checker requires it), but this
    // test's whole point is proving `handleRoute` still tolerates a plain, non-Promise object at
    // runtime (a pre-Next.js-16 host that never wraps `params` at all).
    const context = { params: { kind: "t" } } as unknown as NextTunnelRouteContext;
    const response = await POST(request, context, { settings, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(response.status).toBe(204);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("createTunnelRoute(opts) binds options so a plain `export const { POST } = createTunnelRoute(...)` works", async () => {
    const settings = stubSettings();
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 200 }));
    const { POST: boundPost } = createTunnelRoute({ settings, fetchImpl: fetchImpl as unknown as typeof fetch });

    const request = new Request(`${APP_ORIGIN}/_m/t`, {
      method: "POST",
      headers: { origin: APP_ORIGIN },
      body: new Uint8Array([1]),
    });
    const response = await boundPost(request, { params: Promise.resolve({ kind: "t" }) });

    expect(response.status).toBe(204);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("trusts x-real-ip (the generic clientIp order) for rate-limiting and for Umami's ip", async () => {
    const settings = stubSettings();
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 200 }));
    const request = new Request(`${APP_ORIGIN}/_m/a`, {
      method: "POST",
      headers: { origin: APP_ORIGIN, "content-type": "application/json", "x-real-ip": "203.0.113.50" },
      body: JSON.stringify({ type: "event", payload: {} }),
    });

    const response = await POST(request, { params: Promise.resolve({ kind: "a" }) }, { settings, fetchImpl: fetchImpl as unknown as typeof fetch });

    expect(response.status).toBe(204);
    const init = fetchImpl.mock.calls[0]![1] as RequestInit;
    const sent = JSON.parse(init.body as string) as { payload: { ip?: string } };
    expect(sent.payload.ip).toBe("203.0.113.50");
  });
});

describe("adapters: cloudflare worker handler", () => {
  it.each(KINDS)("handleWorkerTunnel forwards kind '%s' to its destination", async (kind) => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 200 }));
    const { body, contentType, expectedUrlSubstring } = bodyFor(kind);

    const request = new Request(`${APP_ORIGIN}/_m/${kind}`, {
      method: "POST",
      headers: { origin: APP_ORIGIN, "content-type": contentType },
      body,
    });
    const env = {
      AMIRACLE_APP: "test-app",
      AMIRACLE_INGEST_ENDPOINT: "http://127.0.0.1:1",
      AMIRACLE_INGEST_KEY: ingestKey(),
      SENTRY_DSN: "http://testkey@127.0.0.1:1/1",
      AMIRACLE_UMAMI_URL: "http://127.0.0.1:1",
      AMIRACLE_UMAMI_WEBSITE_ID: "website-id",
    };
    const waited: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void waited.push(p) };

    const response = await handleWorkerTunnel(request, env, ctx, { fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(response.status).toBe(204);
    await Promise.all(waited);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]![0])).toContain(expectedUrlSubstring);
  });

  const workerEnv = {
    AMIRACLE_APP: "test-app",
    AMIRACLE_UMAMI_URL: "http://127.0.0.1:1",
    AMIRACLE_UMAMI_WEBSITE_ID: "website-id",
  };

  it("trusts cf-connecting-ip for Umami's ip", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 200 }));
    const request = new Request(`${APP_ORIGIN}/_m/a`, {
      method: "POST",
      headers: { origin: APP_ORIGIN, "content-type": "application/json", "cf-connecting-ip": "203.0.113.51" },
      body: JSON.stringify({ type: "event", payload: {} }),
    });
    const ctx = { waitUntil: (p: Promise<unknown>) => void p };

    const response = await handleWorkerTunnel(request, workerEnv, ctx, { fetchImpl: fetchImpl as unknown as typeof fetch });

    expect(response.status).toBe(204);
    const init = fetchImpl.mock.calls[0]![1] as RequestInit;
    const sent = JSON.parse(init.body as string) as { payload: { ip?: string } };
    expect(sent.payload.ip).toBe("203.0.113.51");
  });

  it("ignores x-real-ip/x-forwarded-for -- only cf-connecting-ip is trusted -- so a forged header does not set the ip", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 200 }));
    const request = new Request(`${APP_ORIGIN}/_m/a`, {
      method: "POST",
      headers: {
        origin: APP_ORIGIN,
        "content-type": "application/json",
        "x-real-ip": "6.6.6.6",
        "x-forwarded-for": "7.7.7.7",
      },
      body: JSON.stringify({ type: "event", payload: { ip: "8.8.8.8" } }),
    });
    const ctx = { waitUntil: (p: Promise<unknown>) => void p };

    const response = await handleWorkerTunnel(request, workerEnv, ctx, { fetchImpl: fetchImpl as unknown as typeof fetch });

    expect(response.status).toBe(204);
    const init = fetchImpl.mock.calls[0]![1] as RequestInit;
    const sent = JSON.parse(init.body as string) as { payload: { ip?: string } };
    expect(sent.payload.ip).toBeUndefined();
  });
});

describe("adapters: express middleware", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  async function startApp(opts: TunnelOptions): Promise<string> {
    const app = express();
    app.post("/_m/:kind", amiracleTunnel(opts));
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const port = (server.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}`;
  }

  it.each(KINDS)("amiracleTunnel forwards kind '%s' to its destination", async (kind) => {
    const settings = stubSettings();
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 200 }));
    const origin = await startApp({ settings, fetchImpl: fetchImpl as unknown as typeof fetch });
    const { body, contentType, expectedUrlSubstring } = bodyFor(kind);

    const res = await fetch(`${origin}/_m/${kind}`, {
      method: "POST",
      headers: { origin, "content-type": contentType },
      body,
    });

    expect(res.status).toBe(204);
    // The forward runs detached from the Express response; give the microtask queue a turn.
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]![0])).toContain(expectedUrlSubstring);
  });

  it("a cross-site Origin is rejected with 403 by the Express adapter too", async () => {
    const settings = stubSettings();
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 200 }));
    const origin = await startApp({ settings, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await fetch(`${origin}/_m/t`, {
      method: "POST",
      headers: { origin: "https://evil.example" },
      body: new Uint8Array([1]),
    });

    expect(res.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  // Regression: readCapped used to call req.destroy() on overflow, which resets the TCP
  // connection before the 204 response can be written -- the fetch below used to reject with
  // UND_ERR_SOCKET instead of ever seeing a status code.
  it("a 300 KB body answers 204 on a live connection (not a socket reset), and nothing is forwarded", async () => {
    const settings = stubSettings();
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 200 }));
    const origin = await startApp({ settings, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await fetch(`${origin}/_m/t`, {
      method: "POST",
      headers: { origin, "content-type": "application/x-protobuf" },
      body: new Uint8Array(300 * 1024),
    });

    expect(res.status).toBe(204);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  // The cheap guards (kind, origin, rate limit) now run before the body is read at all, so a
  // cross-origin request with an oversized body must still get a clean 403 -- not a socket
  // reset from a destroyed stream it never even started reading.
  it("a 300 KB cross-site body still answers 403 on a live connection, not a socket reset", async () => {
    const settings = stubSettings();
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 200 }));
    const origin = await startApp({ settings, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await fetch(`${origin}/_m/t`, {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/x-protobuf" },
      body: new Uint8Array(300 * 1024),
    });

    expect(res.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("resolveExpressIp prefers req.ip (trust proxy), falling back to the raw socket address", () => {
    expect(resolveExpressIp({ ip: "9.9.9.9", socket: { remoteAddress: "1.1.1.1" } } as never)).toBe("9.9.9.9");
    expect(resolveExpressIp({ socket: { remoteAddress: "1.1.1.1" } } as never)).toBe("1.1.1.1");
    expect(resolveExpressIp({} as never)).toBeUndefined();
  });

  it("two different socket addresses get separate rate-limit buckets", () => {
    const limiter = new RateLimiter();
    const ipA = resolveExpressIp({ socket: { remoteAddress: "10.0.0.1" } } as never)!;
    const ipB = resolveExpressIp({ socket: { remoteAddress: "10.0.0.2" } } as never)!;

    expect(isRateLimited(ipA, 1, limiter)).toBe(false);
    expect(isRateLimited(ipA, 1, limiter)).toBe(true); // ipA is now over its own limit...
    expect(isRateLimited(ipB, 1, limiter)).toBe(false); // ...but ipB has its own, untouched bucket.
  });

  // Fix round 2: readCapped used to keep `for await`-ing the stream to completion once over the
  // cap -- memory-bounded, but not time-bounded: a client trickling bytes past the cap (or never
  // finishing) held the connection, and this handler's only response, open indefinitely. These
  // three cases drive amiracleTunnel's real logic directly against an in-memory req/res double,
  // so the timing assertions are exact rather than dependent on real socket/network behaviour.

  it("a declared-oversized Content-Length answers 204 at once, without reading the body", async () => {
    const req = new FakeExpressRequest({ host: "app.example", origin: "http://app.example", "content-length": "300000" });
    const res = new FakeExpressResponse();
    let dataEvents = 0;
    req.on("data", () => {
      dataEvents++;
    });
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 200 }));

    const handler = amiracleTunnel({ settings: stubSettings(), fetchImpl: fetchImpl as unknown as typeof fetch });
    handler(req, res, () => undefined);

    await waitUntil(() => res.ended);
    expect(res.statusCode).toBe(204);
    expect(dataEvents).toBe(0); // readCapped never attached a listener -- it answered before that
    expect(fetchImpl).not.toHaveBeenCalled();
    await waitUntil(() => req.destroyed); // the connection is still actually closed afterward
  });

  it("a slow client sending in small delayed chunks gets 204 within ~1s of crossing the cap, and the connection is closed", async () => {
    const req = new FakeExpressRequest({ host: "app.example", origin: "http://app.example", "content-type": "application/x-protobuf" });
    const res = new FakeExpressResponse();
    const maxBytes = 256 * 1024;
    const handler = amiracleTunnel({ settings: stubSettings(), maxBytes });
    handler(req, res, () => undefined);

    const chunkSize = 32 * 1024;
    let sent = 0;
    let crossedAt: number | undefined;
    for (let i = 0; i < 12 && !res.ended; i++) {
      await new Promise((r) => setTimeout(r, 20)); // a real slow client, not a single fast write
      sent += chunkSize;
      req.emit("data", Buffer.alloc(chunkSize));
      if (crossedAt === undefined && sent > maxBytes) crossedAt = Date.now();
    }

    await waitUntil(() => res.ended);
    expect(res.statusCode).toBe(204);
    expect(crossedAt).toBeDefined();
    expect(Date.now() - crossedAt!).toBeLessThan(1000);
    await waitUntil(() => req.destroyed);
  });

  it("a client that stalls mid-body gets 204 after the read deadline", async () => {
    const req = new FakeExpressRequest({ host: "app.example", origin: "http://app.example", "content-type": "application/x-protobuf" });
    const res = new FakeExpressResponse();
    const handler = amiracleTunnel({ settings: stubSettings(), readDeadlineMs: 50 });
    handler(req, res, () => undefined);

    req.emit("data", Buffer.alloc(1024)); // some data, well under the cap, then nothing else ever
    expect(res.ended).toBe(false);

    await waitUntil(() => res.ended, 2000);
    expect(res.statusCode).toBe(204);
    await waitUntil(() => req.destroyed, 2000);
  });
});

describe("@a-miracle/monitoring/next/tunnel (the entry an app's route re-exports)", () => {
  it("exports GET for /_m/c as well as POST, so `export { GET, POST }` works", async () => {
    const entry = await import("../../src/next/tunnel.js");
    expect(typeof entry.GET).toBe("function");
    expect(typeof entry.POST).toBe("function");
  });
});
