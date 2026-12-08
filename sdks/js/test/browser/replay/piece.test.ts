// sendPiece: gzip to the tunnel, plain JSON straight to Umami, Umami's per-piece limits.
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEEPALIVE_BUDGET, sendPiece } from "../../../src/browser/replay/piece.js";

const tunnel = { transport: "tunnel" as const, tunnel: "/_m" };
const direct = { transport: "direct" as const, tunnel: "/_m", umamiUrl: "https://umami.example.com/", umamiWebsiteId: "web-1" };

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

// A tunnel send gzips first (CompressionStream, asynchronous): under a loaded test run that can take
// longer than settle()'s 50 ms, and a send landing after its test ends is counted in the next one.
async function sends(n: number, fetchMock: ReturnType<typeof vi.fn>): Promise<void> {
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(n), { timeout: 5_000 });
}

describe("sendPiece", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("tunnel: gzips {type, payload} to /r with the visit header", async () => {
    sendPiece("record", { events: [{ type: 2 }], timestamp: 5 }, "tok-1", tunnel);
    await sends(1, fetchMock);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/_m/r");
    expect(init.headers["content-encoding"]).toBe("gzip");
    expect(init.headers["x-amiracle-visit"]).toBe("tok-1");
    expect(JSON.parse(gunzipSync(Buffer.from(init.body as Uint8Array)).toString())).toEqual({ type: "record", payload: { events: [{ type: 2 }], timestamp: 5 } });
  });

  it("tunnel: with no CompressionStream nothing is sent (never uncompressed)", async () => {
    vi.stubGlobal("CompressionStream", undefined);
    sendPiece("record", { events: [{ type: 2 }], timestamp: 5 }, "tok-1", tunnel);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("direct: plain JSON to {umamiUrl}/api/record with the website and x-umami-cache (a ruling: Umami takes no gzip bodies)", async () => {
    sendPiece("heatmap", { events: [{ type: "click" }], timestamp: 5 }, "tok-2", direct);
    await settle();

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://umami.example.com/api/record");
    expect(init.headers["x-umami-cache"]).toBe("tok-2");
    expect(init.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse(init.body as string)).toEqual({ type: "heatmap", payload: { website: "web-1", events: [{ type: "click" }], timestamp: 5 } });
  });

  it("an ordinary piece is a plain fetch, never keepalive (the page's keepalive quota stays with error reports)", async () => {
    sendPiece("record", { events: [{ type: 3 }], timestamp: 1 }, "t", tunnel);
    sendPiece("record", { events: [{ type: 3 }], timestamp: 2 }, "t", direct);
    await sends(2, fetchMock);
    expect(fetchMock.mock.calls.map((c) => c[1].keepalive)).toEqual([false, false]);
  });

  it("pagehide sends are keepalive only within the 16 KiB replay budget in flight, freed when one settles", async () => {
    expect(KEEPALIVE_BUDGET).toBe(16 * 1024);
    const pending: (() => void)[] = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => pending.push(() => resolve(new Response(null, { status: 204 })))));
    // Plain JSON (direct) so the body size is exact: three pieces of ~7 KB each.
    const piece = () => sendPiece("record", { events: [{ data: "x".repeat(7_000) }], timestamp: 1 }, "t", direct, true);
    piece();
    piece();
    piece();
    await settle();
    const sizes = fetchMock.mock.calls.map((c) => new Blob([c[1].body as string]).size);
    expect(sizes[0]! + sizes[1]!).toBeLessThanOrEqual(KEEPALIVE_BUDGET);
    expect(sizes[0]! + sizes[1]! + sizes[2]!).toBeGreaterThan(KEEPALIVE_BUDGET);
    expect(fetchMock.mock.calls.map((c) => c[1].keepalive)).toEqual([true, true, false]);
    pending.shift()!(); // one settles: its share of the budget comes back
    await settle();
    piece();
    await settle();
    expect(fetchMock.mock.calls[3]![1].keepalive).toBe(true);
    for (const done of pending) done();
    await settle();
  });

  it("drops a piece over 200 events or 1,000,000 bytes, on both paths", async () => {
    const many = Array.from({ length: 201 }, () => ({ type: 3 }));
    const big = [{ data: "x".repeat(1_000_001) }];
    for (const config of [tunnel, direct]) {
      sendPiece("record", { events: many, timestamp: 1 }, "t", config);
      sendPiece("record", { events: big, timestamp: 1 }, "t", config);
    }
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never throws, and does not retry, when the network fails", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    expect(() => sendPiece("record", { events: [{ type: 2 }], timestamp: 1 }, "t", tunnel)).not.toThrow();
    await sends(1, fetchMock);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
