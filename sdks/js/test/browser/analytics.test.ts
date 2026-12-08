// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anonymizeUrl } from "../../src/core/anonymize.js";
import { sendEvent, type AnalyticsConfig } from "../../src/browser/analytics.js";

function tunnelConfig(overrides: Partial<AnalyticsConfig> = {}): AnalyticsConfig {
  return {
    transport: "tunnel",
    tunnel: "/_m",
    anonymize: (url) => anonymizeUrl(url),
    respectDoNotTrack: true,
    ...overrides,
  };
}

describe("analytics", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(window.navigator, "doNotTrack", { value: undefined, configurable: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("tunnel mode posts to /_m/a with no website ID in the body", () => {
    sendEvent(tunnelConfig(), "offer_sent", { count: 3 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/_m/a");
    const body = JSON.parse(init.body as string);
    expect(body.type).toBe("event");
    expect(body.payload.name).toBe("offer_sent");
    expect(body.payload.data).toEqual({ count: 3 });
    expect(body.payload).not.toHaveProperty("website");
  });

  it("direct mode posts to <umamiUrl>/api/send with the website ID in the body", () => {
    sendEvent(
      tunnelConfig({ transport: "direct", umamiUrl: "https://umami.example.com", umamiWebsiteId: "web-123" }),
      "offer_sent",
      { count: 3 },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://umami.example.com/api/send");
    const body = JSON.parse(init.body as string);
    expect(body.payload.website).toBe("web-123");
  });

  it("scrubs the document title and caps it at Umami's 500 characters (I4)", () => {
    document.title = "Inbox ann@example.com " + "Authorization: Bearer abcdef1234567890abcdef1234567890 " + "z".repeat(800);
    sendEvent(tunnelConfig(), "offer_sent");

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(body.payload.title).not.toContain("ann@example.com");
    expect(body.payload.title).not.toContain("abcdef1234567890abcdef1234567890");
    expect(body.payload.title.length).toBeLessThanOrEqual(500);
    document.title = "";
  });

  it("drops non-primitive property values", () => {
    sendEvent(tunnelConfig(), "offer_sent", {
      count: 3,
      nested: { a: 1 },
      list: [1, 2],
      fn: () => undefined,
      nothing: null,
      missing: undefined,
    });

    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse(init.body as string);
    expect(body.payload.data).toEqual({ count: 3 });
  });

  it("respects Do Not Track by default: no analytics request at all", () => {
    Object.defineProperty(window.navigator, "doNotTrack", { value: "1", configurable: true });

    sendEvent(tunnelConfig(), "offer_sent", { count: 3 });

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
