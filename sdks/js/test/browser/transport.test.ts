// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { send, sendFinal } from "../../src/browser/transport.js";

// Review fix 3: `sendBeacon` cannot set an `authorization` header -- using it regardless of
// `headers` on the page-hiding path silently dropped direct mode's `Bearer <publicKey>`, so
// every hide-time CLS/INP/final-LCP/last-span-batch post in direct mode went out unauthenticated
// and was rejected by the gate. `send`/`sendFinal` must fall back to `fetch(..., { keepalive:
// true })` whenever `headers` carries anything beyond `content-type`, even while hiding; tunnel
// mode (no extra headers) should still prefer `sendBeacon` while hiding, unchanged.

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "visibilityState", { value: hidden ? "hidden" : "visible", configurable: true });
}

describe("transport: sendBeacon vs fetch on the hiding path", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let sendBeaconMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    sendBeaconMock = vi.fn().mockReturnValue(true);
    vi.stubGlobal("navigator", { ...navigator, sendBeacon: sendBeaconMock });
    setHidden(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setHidden(false);
  });

  it("direct mode (bearer header) while hiding uses fetch with keepalive and the header, not sendBeacon", () => {
    send("https://ingest.example.com/v1/logs", "{}", { authorization: "Bearer amk_pub_abc" });

    expect(sendBeaconMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://ingest.example.com/v1/logs");
    expect(init.keepalive).toBe(true);
    expect(init.headers.authorization).toBe("Bearer amk_pub_abc");
  });

  it("tunnel mode (no extra headers) while hiding still uses sendBeacon", () => {
    send("/_m/a", "{}");

    expect(sendBeaconMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sendFinal (the trace/vitals flush-on-hide path) also keeps the bearer header via fetch", () => {
    sendFinal("https://ingest.example.com/v1/traces", "{}", { authorization: "Bearer amk_pub_abc" });

    expect(sendBeaconMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.keepalive).toBe(true);
    expect(init.headers.authorization).toBe("Bearer amk_pub_abc");
  });

  it("sendFinal with no extra headers still prefers sendBeacon", () => {
    sendFinal("/_m/t", "{}");

    expect(sendBeaconMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("send not while hiding always uses fetch with keepalive regardless of headers", () => {
    setHidden(false);
    send("/_m/a", "{}");

    expect(sendBeaconMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![1].keepalive).toBe(true);
  });
});
