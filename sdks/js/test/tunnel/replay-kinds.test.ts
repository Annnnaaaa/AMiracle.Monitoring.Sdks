import { EventEmitter } from "node:events";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSettings, type Settings } from "../../src/core/settings.js";
import { gunzipCapped } from "../../src/tunnel/forward.js";
import { resetConfigCache } from "../../src/tunnel/config.js";
import { amiracleTunnel, type ExpressLikeRequest, type ExpressLikeResponse } from "../../src/tunnel/express.js";
import { handleTunnel, type TunnelOptions } from "../../src/tunnel/index.js";
import { GET, POST } from "../../src/tunnel/next.js";

const APP_ORIGIN = "https://app.example";
const GATE = "http://gate.test:9000";
const UMAMI = "http://umami.test:3000";
const WEBSITE = "11111111-1111-4111-8111-111111111111";
const GATE_JSON = JSON.stringify({
  replay: { mode: "errors", share: 1, beforeErrorMs: 60000, afterErrorMs: 30000, maxLengthMs: 900000, hide: [] },
  heatmaps: { enabled: true, share: 0.1 },
  umami: { websiteId: WEBSITE, viewerUrl: "https://stats.example/websites/x" },
});
/** What the browser gets: the gate's JSON without the website id (the viewer link stays). */
const SERVED_JSON = JSON.stringify({ ...JSON.parse(GATE_JSON), umami: { viewerUrl: "https://stats.example/websites/x" } });

let ipCounter = 0;
/** Every test gets a visitor IP of its own: the rate buckets are process-wide. */
function freshIp(): string {
  ipCounter += 1;
  return `198.51.100.${ipCounter}`;
}

function settingsFor(overrides: Partial<Settings> = {}): Settings {
  return resolveSettings(
    {},
    {
      defaultApp: "test-app",
      ingestEndpoint: new URL(GATE),
      ingestKey: "amk_srv_" + "a".repeat(24),
      umamiUrl: new URL(UMAMI),
      umamiWebsiteId: WEBSITE,
      ...overrides,
    },
  );
}

type Call = { url: string; init: RequestInit };

/** A fetch stub that records calls and answers per URL. */
function stubFetch(answer: (url: string, init: RequestInit) => Response | Promise<Response>): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return answer(String(url), init);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function req(kind: string, method: string, body: BodyInit | undefined, headers: Record<string, string> = {}): Request {
  return new Request(`${APP_ORIGIN}/_m/${kind}`, {
    method,
    headers: { origin: APP_ORIGIN, "user-agent": "TestBrowser/1.0", ...headers },
    body,
  });
}

function recordBody(extra: Record<string, unknown> = {}, type = "record"): string {
  return JSON.stringify({ type, payload: { website: "attacker-site", events: [{ type: 4 }], timestamp: 1700000000, ...extra } });
}

function replayPiece(json: string, visit = "token-abc.def"): Request {
  return req("r", "POST", gzipSync(json), { "content-encoding": "gzip", "x-amiracle-visit": visit, "content-type": "application/json" });
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 150));
}

beforeEach(() => resetConfigCache());
afterEach(() => vi.useRealTimers());

describe("GET /_m/c", () => {
  it("serves the gate's JSON, without the website id, with Cache-Control private, max-age=300, keyed like the other gate calls", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response(GATE_JSON, { status: 200 }));
    const response = await handleTunnel(req("c", "GET", undefined), "c", { settings: settingsFor(), fetchImpl, clientIp: freshIp() });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, max-age=300");
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = await response.text();
    const gate = JSON.parse(GATE_JSON) as { umami: { viewerUrl: string } };
    expect(JSON.parse(body)).toEqual({ ...gate, umami: { viewerUrl: gate.umami.viewerUrl } });
    expect(body).not.toContain("websiteId");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${GATE}/v1/config`);
    expect((calls[0]!.init.headers as Record<string, string>)["authorization"]).toBe(`Bearer amk_srv_${"a".repeat(24)}`);
  });

  it("caches in memory for 5 minutes, then asks the gate again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { fetchImpl, calls } = stubFetch(() => new Response(GATE_JSON, { status: 200 }));
    const opts: TunnelOptions = { settings: settingsFor(), fetchImpl, clientIp: freshIp() };

    await handleTunnel(req("c", "GET", undefined), "c", opts);
    vi.setSystemTime(Date.now() + 4 * 60_000);
    const second = await handleTunnel(req("c", "GET", undefined), "c", opts);
    expect(await second.text()).toBe(SERVED_JSON);
    expect(calls).toHaveLength(1);

    vi.setSystemTime(Date.now() + 2 * 60_000);
    await handleTunnel(req("c", "GET", undefined), "c", opts);
    expect(calls).toHaveLength(2);
  });

  it("answers the 'off' fallback with max-age=30 when the gate fails, and keeps it 30 seconds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { fetchImpl, calls } = stubFetch(() => new Response("boom", { status: 500 }));
    const opts: TunnelOptions = { settings: settingsFor(), fetchImpl, clientIp: freshIp() };

    const first = await handleTunnel(req("c", "GET", undefined), "c", opts);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, max-age=30");
    expect(JSON.parse(await first.text())).toEqual({ replay: { mode: "off" }, heatmaps: { enabled: false } });

    await handleTunnel(req("c", "GET", undefined), "c", opts);
    expect(calls).toHaveLength(1);
    vi.setSystemTime(Date.now() + 31_000);
    await handleTunnel(req("c", "GET", undefined), "c", opts);
    expect(calls).toHaveLength(2);
  });

  it("falls back on a network error and on a body that is not a JSON object", async () => {
    const down = stubFetch(() => {
      throw new Error("ECONNREFUSED");
    });
    const a = await handleTunnel(req("c", "GET", undefined), "c", { settings: settingsFor(), fetchImpl: down.fetchImpl, clientIp: freshIp() });
    expect(a.headers.get("cache-control")).toBe("private, max-age=30");

    resetConfigCache();
    const junk = stubFetch(() => new Response("<html>", { status: 200 }));
    const b = await handleTunnel(req("c", "GET", undefined), "c", { settings: settingsFor(), fetchImpl: junk.fetchImpl, clientIp: freshIp() });
    expect(JSON.parse(await b.text())).toEqual({ replay: { mode: "off" }, heatmaps: { enabled: false } });
  });

  it("waits at most 2 s on a cache miss even with exportTimeoutMs at 30000, then answers the fallback with max-age=30", async () => {
    const stalled = stubFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const started = Date.now();
    const response = await handleTunnel(req("c", "GET", undefined), "c", {
      settings: settingsFor({ exportTimeoutMs: 30_000 }),
      fetchImpl: stalled.fetchImpl,
      clientIp: freshIp(),
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1900);
    expect(elapsed).toBeLessThan(3000);
    expect(response.headers.get("cache-control")).toBe("private, max-age=30");
    expect(JSON.parse(await response.text())).toEqual({ replay: { mode: "off" }, heatmaps: { enabled: false } });
  });

  it("serves the settings even when Umami is not configured", async () => {
    const { fetchImpl } = stubFetch(() => new Response(GATE_JSON, { status: 200 }));
    const response = await handleTunnel(req("c", "GET", undefined), "c", {
      settings: settingsFor({ umamiUrl: undefined, umamiWebsiteId: undefined }),
      fetchImpl,
      clientIp: freshIp(),
    });
    expect(await response.text()).toBe(SERVED_JSON);
  });

  it("refuses a cross-origin request and a non-GET", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response(GATE_JSON, { status: 200 }));
    const cross = new Request(`${APP_ORIGIN}/_m/c`, { method: "GET", headers: { origin: "https://evil.example" } });
    expect((await handleTunnel(cross, "c", { settings: settingsFor(), fetchImpl, clientIp: freshIp() })).status).toBe(403);
    const post = await handleTunnel(req("c", "POST", "x"), "c", { settings: settingsFor(), fetchImpl, clientIp: freshIp() });
    expect(post.status).toBe(405);
    expect(calls).toHaveLength(0);
  });
});

describe("POST /_m/v", () => {
  it("asks Umami for an identify with no id and no data, and answers exactly {cache}", async () => {
    const { fetchImpl, calls } = stubFetch(
      () => new Response(JSON.stringify({ cache: "tok.en", sessionId: "s-1", visitId: "v-1", extra: true }), { status: 200 }),
    );
    const ip = freshIp();
    const response = await handleTunnel(
      req("v", "POST", JSON.stringify({ hostname: "app.example", url: "/journal/:id", id: "smuggled", data: { a: 1 } }), {
        "content-type": "application/json",
      }),
      "v",
      { settings: settingsFor(), fetchImpl, clientIp: ip },
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(JSON.stringify({ cache: "tok.en" }));
    expect(calls[0]!.url).toBe(`${UMAMI}/api/send`);
    const sent = JSON.parse(calls[0]!.init.body as string) as { type: string; payload: Record<string, unknown> };
    expect(sent.type).toBe("identify");
    expect(sent.payload).toMatchObject({ website: WEBSITE, hostname: "app.example", url: "/journal/:id", ip, userAgent: "TestBrowser/1.0" });
    expect(sent.payload).not.toHaveProperty("id");
    expect(sent.payload).not.toHaveProperty("data");
  });

  it("answers 204 with no body when Umami fails or has no token (a bot answer)", async () => {
    for (const answer of [() => new Response("no", { status: 500 }), () => new Response(JSON.stringify({ beep: "boop" }), { status: 200 })]) {
      const { fetchImpl } = stubFetch(answer);
      const response = await handleTunnel(req("v", "POST", ""), "v", { settings: settingsFor(), fetchImpl, clientIp: freshIp() });
      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
    }
  });

  it("waits at most 2 seconds for a stalled Umami", async () => {
    const stalled = stubFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const started = Date.now();
    const response = await handleTunnel(req("v", "POST", ""), "v", { settings: settingsFor(), fetchImpl: stalled.fetchImpl, clientIp: freshIp() });
    const elapsed = Date.now() - started;

    expect(response.status).toBe(204);
    expect(elapsed).toBeGreaterThanOrEqual(1900);
    expect(elapsed).toBeLessThan(3000);
  });

  it("answers 204 without calling anyone when Umami is not configured", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response("{}", { status: 200 }));
    const response = await handleTunnel(req("v", "POST", ""), "v", {
      settings: settingsFor({ umamiUrl: undefined, umamiWebsiteId: undefined }),
      fetchImpl,
      clientIp: freshIp(),
    });
    expect(response.status).toBe(204);
    expect(calls).toHaveLength(0);
  });

  it("refuses a cross-origin request", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response("{}", { status: 200 }));
    const cross = new Request(`${APP_ORIGIN}/_m/v`, { method: "POST", headers: { origin: "https://evil.example" }, body: "" });
    expect((await handleTunnel(cross, "v", { settings: settingsFor(), fetchImpl, clientIp: freshIp() })).status).toBe(403);
    expect(calls).toHaveLength(0);
  });
});

describe("POST /_m/r", () => {
  it("answers 204 at once and forwards the decompressed body with the server's website id and the visitor's address", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response("{}", { status: 200 }));
    const ip = freshIp();
    const response = await handleTunnel(replayPiece(recordBody({ junk: "dropped" })), "r", { settings: settingsFor(), fetchImpl, clientIp: ip });
    expect(response.status).toBe(204);
    await settle();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${UMAMI}/api/record`);
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["x-umami-cache"]).toBe("token-abc.def");
    expect(headers["x-real-ip"]).toBe(ip);
    expect(headers["x-forwarded-for"]).toBe(ip);
    expect(headers["user-agent"]).toBe("TestBrowser/1.0");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      type: "record",
      payload: { website: WEBSITE, events: [{ type: 4 }], timestamp: 1700000000 },
    });
  });

  it("forwards a heatmap piece too", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response("{}", { status: 200 }));
    await handleTunnel(replayPiece(recordBody({ events: [{ type: "click", url: "/a" }] }, "heatmap")), "r", {
      settings: settingsFor(),
      fetchImpl,
      clientIp: freshIp(),
    });
    await settle();
    expect((JSON.parse(calls[0]!.init.body as string) as { type: string }).type).toBe("heatmap");
  });

  it("drops a gzip bomb (a few KB that inflate to 20 MB) without forwarding", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response("{}", { status: 200 }));
    // Valid JSON, so only the size cap can be what stops it.
    const bomb = gzipSync(recordBody({ events: [{ filler: "x".repeat(20 * 1024 * 1024) }] }));
    expect(bomb.byteLength).toBeLessThan(64 * 1024);
    const request = req("r", "POST", bomb, { "content-encoding": "gzip", "x-amiracle-visit": "tok" });
    expect((await handleTunnel(request, "r", { settings: settingsFor(), fetchImpl, clientIp: freshIp() })).status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 500)); // inflating 20 MB takes a while, if it were allowed to
    expect(calls).toHaveLength(0);
  });

  it("accepts a body that inflates to just under 1 MB", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response("{}", { status: 200 }));
    const filler = "x".repeat(900_000);
    await handleTunnel(replayPiece(recordBody({ events: [{ filler }] })), "r", { settings: settingsFor(), fetchImpl, clientIp: freshIp() });
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 5000 });
  });

  it.each([
    ["not gzip at all", () => req("r", "POST", "plain text", { "content-encoding": "gzip", "x-amiracle-visit": "tok" })],
    ["no content-encoding", () => req("r", "POST", gzipSync(recordBody()), { "x-amiracle-visit": "tok" })],
    ["no visit token", () => req("r", "POST", gzipSync(recordBody()), { "content-encoding": "gzip" })],
    ["a visit token with odd characters", () => replayPiece(recordBody(), "bad token; with spaces")],
    ["gzip of text that is not JSON", () => replayPiece("not json")],
    ["a type other than record/heatmap", () => replayPiece(recordBody({}, "event"))],
    ["events that are not an array", () => replayPiece(recordBody({ events: "no" }))],
    ["more than 200 events", () => replayPiece(recordBody({ events: Array.from({ length: 201 }, () => ({})) }))],
    ["a timestamp that is not a number", () => replayPiece(recordBody({ timestamp: "later" }))],
    ["a payload that is missing", () => replayPiece(JSON.stringify({ type: "record" }))],
  ])("drops %s", async (_name, build) => {
    const { fetchImpl, calls } = stubFetch(() => new Response("{}", { status: 200 }));
    const response = await handleTunnel(build(), "r", { settings: settingsFor(), fetchImpl, clientIp: freshIp() });
    expect(response.status).toBe(204);
    await settle();
    expect(calls).toHaveLength(0);
  });

  it("drops silently when Umami is not configured", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response("{}", { status: 200 }));
    const response = await handleTunnel(replayPiece(recordBody()), "r", {
      settings: settingsFor({ umamiUrl: undefined, umamiWebsiteId: undefined }),
      fetchImpl,
      clientIp: freshIp(),
    });
    expect(response.status).toBe(204);
    await settle();
    expect(calls).toHaveLength(0);
  });

  it("refuses a cross-origin request", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response("{}", { status: 200 }));
    const cross = new Request(`${APP_ORIGIN}/_m/r`, {
      method: "POST",
      headers: { origin: "https://evil.example", "content-encoding": "gzip", "x-amiracle-visit": "tok" },
      body: gzipSync(recordBody()),
    });
    expect((await handleTunnel(cross, "r", { settings: settingsFor(), fetchImpl, clientIp: freshIp() })).status).toBe(403);
    await settle();
    expect(calls).toHaveLength(0);
  });

  it("drops a request over the 256 KB wire cap", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response("{}", { status: 200 }));
    const big = Buffer.alloc(300 * 1024, 7);
    const request = req("r", "POST", big, { "content-encoding": "gzip", "x-amiracle-visit": "tok" });
    expect((await handleTunnel(request, "r", { settings: settingsFor(), fetchImpl, clientIp: freshIp() })).status).toBe(204);
    await settle();
    expect(calls).toHaveLength(0);
  });
});

describe("gunzipCapped", () => {
  it("stops pulling from the inflater shortly after the cap instead of inflating everything", async () => {
    const RealDS = globalThis.DecompressionStream;
    let pulled = 0;
    class CountingDS {
      readonly writable: WritableStream<BufferSource>;
      readonly readable: ReadableStream<Uint8Array>;
      constructor(format: CompressionFormat) {
        const real = new RealDS(format);
        this.writable = real.writable;
        this.readable = real.readable.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              pulled += chunk.byteLength;
              controller.enqueue(chunk);
            },
          }),
        );
      }
    }
    vi.stubGlobal("DecompressionStream", CountingDS);
    try {
      const total = 100 * 1024 * 1024;
      const out = await gunzipCapped(gzipSync(Buffer.alloc(total, 0x61)), 1_000_000);
      expect(out).toBeUndefined();
      expect(pulled).toBeGreaterThan(1_000_000);
      expect(pulled).toBeLessThan(8 * 1024 * 1024); // far below the 100 MB a check-after-inflate would pull
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the replay bucket", () => {
  it("refuses the 21st replay request in a minute while 'e' from the same visitor still passes", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response("{}", { status: 200 }));
    const ip = freshIp();
    const opts: TunnelOptions = { settings: settingsFor({ sentryDsn: "http://k@sentry.test:1/1" }), fetchImpl, clientIp: ip };

    for (let i = 0; i < 20; i += 1) await handleTunnel(replayPiece(recordBody()), "r", opts);
    await settle();
    const forwardedBefore = calls.filter((c) => c.url.endsWith("/api/record")).length;
    expect(forwardedBefore).toBe(20);

    await handleTunnel(replayPiece(recordBody()), "r", opts);
    await settle();
    expect(calls.filter((c) => c.url.endsWith("/api/record"))).toHaveLength(20);

    const envelope = `${JSON.stringify({ event_id: "abc" })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify({})}\n`;
    await handleTunnel(req("e", "POST", envelope, { "content-type": "application/x-sentry-envelope" }), "e", opts);
    await settle();
    expect(calls.some((c) => c.url.includes("/envelope/"))).toBe(true);

    // The two buckets are separate: e keeps its own 30 a minute (this was the 1st of them).
    for (let i = 0; i < 29; i += 1) await handleTunnel(req("e", "POST", envelope, { "content-type": "application/x-sentry-envelope" }), "e", opts);
    await settle();
    expect(calls.filter((c) => c.url.includes("/envelope/"))).toHaveLength(30);
  });

  it("is shared by v and r, and does not count c", async () => {
    const { fetchImpl } = stubFetch(() => new Response(JSON.stringify({ cache: "t" }), { status: 200 }));
    const ip = freshIp();
    const opts: TunnelOptions = { settings: settingsFor(), fetchImpl, clientIp: ip };

    for (let i = 0; i < 10; i += 1) await handleTunnel(req("v", "POST", ""), "v", opts);
    for (let i = 0; i < 10; i += 1) await handleTunnel(replayPiece(recordBody()), "r", opts);
    expect((await handleTunnel(req("v", "POST", ""), "v", opts)).status).toBe(204); // the 21st, limited
    expect((await handleTunnel(req("c", "GET", undefined), "c", opts)).status).toBe(200); // c uses the 30/min bucket
  });

  it("counts c in the existing 30-a-minute bucket with t, l, e, a", async () => {
    const { fetchImpl } = stubFetch(() => new Response(GATE_JSON, { status: 200 }));
    const opts: TunnelOptions = { settings: settingsFor(), fetchImpl, clientIp: freshIp() };
    for (let i = 0; i < 30; i += 1) expect((await handleTunnel(req("c", "GET", undefined), "c", opts)).status).toBe(200);
    expect((await handleTunnel(req("c", "GET", undefined), "c", opts)).status).toBe(204);
  });
});

describe("adapters", () => {
  it("next.js: GET serves c, POST serves v", async () => {
    const { fetchImpl } = stubFetch((url) =>
      url.endsWith("/v1/config") ? new Response(GATE_JSON, { status: 200 }) : new Response(JSON.stringify({ cache: "nx", sessionId: "s" }), { status: 200 }),
    );
    const opts: TunnelOptions = { settings: settingsFor(), fetchImpl, clientIp: freshIp() };

    const config = await GET(req("c", "GET", undefined), { params: Promise.resolve({ kind: "c" }) }, opts);
    expect(await config.text()).toBe(SERVED_JSON);
    const visit = await POST(req("v", "POST", ""), { params: Promise.resolve({ kind: "v" }) }, opts);
    expect(await visit.text()).toBe(JSON.stringify({ cache: "nx" }));
  });

  it("express: writes the body and headers of c and v", async () => {
    const { fetchImpl } = stubFetch((url) =>
      url.endsWith("/v1/config") ? new Response(GATE_JSON, { status: 200 }) : new Response(JSON.stringify({ cache: "ex" }), { status: 200 }),
    );
    const handler = amiracleTunnel({ settings: settingsFor(), fetchImpl, clientIp: freshIp() });

    async function call(kind: string, method: string): Promise<{ status: number | undefined; headers: Record<string, string>; body: string }> {
      const request = new EventEmitter() as EventEmitter & ExpressLikeRequest;
      Object.assign(request, {
        method,
        url: `/_m/${kind}`,
        originalUrl: `/_m/${kind}`,
        params: { kind },
        headers: { host: "app.example", origin: "http://app.example", "content-length": "0" },
        resume: () => request,
        destroy: () => request,
      });
      const out = { status: undefined as number | undefined, headers: {} as Record<string, string>, body: "" };
      const response = new EventEmitter() as EventEmitter & ExpressLikeResponse;
      Object.assign(response, {
        status: (code: number) => {
          out.status = code;
          return response;
        },
        setHeader: (name: string, value: string) => {
          out.headers[name.toLowerCase()] = value;
        },
        end: (chunk?: string) => {
          out.body = chunk ?? "";
          queueMicrotask(() => response.emit("finish"));
        },
      });
      const done = new Promise<void>((resolve) => response.on("finish", () => resolve()));
      handler(request, response, () => undefined);
      queueMicrotask(() => request.emit("end")); // an empty body
      await done;
      return out;
    }

    const config = await call("c", "GET");
    expect(config.status).toBe(200);
    expect(config.headers["cache-control"]).toBe("private, max-age=300");
    expect(config.body).toBe(SERVED_JSON);

    const visit = await call("v", "POST");
    expect(visit.status).toBe(200);
    expect(visit.body).toBe(JSON.stringify({ cache: "ex" }));
  });
});
