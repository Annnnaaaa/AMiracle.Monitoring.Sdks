// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const { initMonitoringMock } = vi.hoisted(() => ({ initMonitoringMock: vi.fn() }));
vi.mock("../../src/browser/index.js", () => ({ initMonitoring: initMonitoringMock }));

import { autoInit } from "../../src/script/index.js";

function makeScript(attrs: Record<string, string>): HTMLScriptElement {
  const script = document.createElement("script");
  for (const [key, value] of Object.entries(attrs)) script.setAttribute(key, value);
  return script;
}

describe("script entry (<script data-app=... >)", () => {
  beforeEach(() => {
    initMonitoringMock.mockClear();
  });

  it("calls initMonitoring with exactly the data- attribute values", () => {
    const script = makeScript({
      "data-app": "site",
      "data-transport": "direct",
      "data-ingest-url": "https://ingest.example.com",
      "data-public-key": "amk_pub_abc",
      "data-dsn": "https://key@o0.example.com/1",
      "data-umami-url": "https://umami.example.com",
      "data-umami-website-id": "web-123",
    });

    autoInit(script);

    expect(initMonitoringMock).toHaveBeenCalledTimes(1);
    expect(initMonitoringMock).toHaveBeenCalledWith({
      app: "site",
      env: undefined,
      release: undefined,
      transport: "direct",
      tunnel: undefined,
      ingestUrl: "https://ingest.example.com",
      publicKey: "amk_pub_abc",
      dsn: "https://key@o0.example.com/1",
      umamiUrl: "https://umami.example.com",
      umamiWebsiteId: "web-123",
      errors: undefined,
      analytics: undefined,
      vitals: undefined,
      traces: undefined,
      replay: undefined,
    });
  });

  it('data-errors="false" turns errors off (and the other switches work the same way)', () => {
    const script = makeScript({ "data-app": "site", "data-errors": "false", "data-analytics": "false" });

    autoInit(script);

    const opts = initMonitoringMock.mock.calls[0]![0];
    expect(opts.errors).toBe(false);
    expect(opts.analytics).toBe(false);
    expect(opts.vitals).toBeUndefined();
    expect(opts.traces).toBeUndefined();
  });

  it("a missing data-app does not call initMonitoring, and warns exactly once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const script = makeScript({ "data-transport": "direct" });

    autoInit(script);

    expect(initMonitoringMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('data-replay="false" turns replay off; absent leaves the default', () => {
    autoInit(makeScript({ "data-app": "site", "data-replay": "false" }));
    expect(initMonitoringMock.mock.calls[0]![0].replay).toBe(false);

    initMonitoringMock.mockClear();
    autoInit(makeScript({ "data-app": "site" }));
    expect(initMonitoringMock.mock.calls[0]![0].replay).toBeUndefined();
  });

  it('data-events="offer_sent,offer_viewed" becomes BrowserOptions.events (review fix 7)', () => {
    const script = makeScript({ "data-app": "site", "data-events": "offer_sent, offer_viewed" });

    autoInit(script);

    const opts = initMonitoringMock.mock.calls[0]![0];
    expect(opts.events).toEqual(["offer_sent", "offer_viewed"]);
  });

  it("omitting data-events leaves BrowserOptions.events undefined", () => {
    const script = makeScript({ "data-app": "site" });

    autoInit(script);

    const opts = initMonitoringMock.mock.calls[0]![0];
    expect(opts.events).toBeUndefined();
  });

  it("a null script (no document.currentScript) is a silent no-op", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    autoInit(null);

    expect(initMonitoringMock).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
