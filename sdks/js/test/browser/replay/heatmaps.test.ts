// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anonymizeUrl } from "../../../src/core/anonymize.js";

const { sendPieceMock } = vi.hoisted(() => ({ sendPieceMock: vi.fn() }));
vi.mock("../../../src/browser/replay/piece.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../../src/browser/replay/piece.js")>()), sendPiece: sendPieceMock }));

import { HEATMAP_FLUSH_MS, startHeatmaps } from "../../../src/browser/replay/heatmaps.js";
import { resetPaceForTests } from "../../../src/browser/replay/pace.js";
import type { ClientSettings, ReplayConfig } from "../../../src/browser/replay/settings.js";

const config: ReplayConfig = { transport: "tunnel", tunnel: "/_m", anonymize: (u) => anonymizeUrl(u), respectDoNotTrack: true };
const settings: ClientSettings = { replay: { mode: "off", share: 0, beforeErrorMs: 0, afterErrorMs: 0, maxLengthMs: 0, hide: [] }, heatmaps: { enabled: true, share: 1 } };

function click(init: MouseEventInit & { trusted?: boolean } = {}): void {
  const { trusted = true, ...rest } = init;
  const event = new MouseEvent("click", { bubbles: true, clientX: 10, clientY: 20, button: 0, ...rest });
  Object.defineProperty(event, "isTrusted", { value: trusted });
  document.body.dispatchEvent(event);
}

const sent = () => sendPieceMock.mock.calls.map((c) => ({ type: c[0], events: c[1].events as Record<string, unknown>[], token: c[2] }));

describe("heatmap collector", () => {
  beforeEach(() => {
    resetPaceForTests();
    vi.useFakeTimers();
    sendPieceMock.mockClear();
    window.history.pushState(null, "", "/orders/123456?email=a@b.c");
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  // A started collector keeps its listeners for the page; each test stops its own.
  let consent = true;
  let stop = () => {};
  beforeEach(() => {
    consent = true;
  });
  afterEach(() => stop());
  async function fresh() {
    stop = startHeatmaps(settings, "tok", config, () => consent);
  }

  it("a left, trusted click carries the anonymized path and only positions and sizes", async () => {
    await fresh();
    click();
    await vi.advanceTimersByTimeAsync(HEATMAP_FLUSH_MS);

    const [piece] = sent().filter((p) => p.events.some((e) => e.type === "click"));
    expect(piece!.type).toBe("heatmap");
    expect(piece!.token).toBe("tok");
    const event = piece!.events.find((e) => e.type === "click")!;
    expect(event.url).toBe("/orders/:id");
    expect(Object.keys(event).sort()).toEqual(["pageH", "pageW", "pageX", "pageY", "timestamp", "type", "url", "viewportH", "viewportW", "x", "y"]);
    expect(JSON.stringify(event)).not.toContain("email");
  });

  it("ignores untrusted clicks and non-left buttons", async () => {
    await fresh();
    click({ trusted: false });
    click({ button: 2 });
    await vi.advanceTimersByTimeAsync(HEATMAP_FLUSH_MS * 2);
    expect(sent().flatMap((p) => p.events).filter((e) => e.type === "click")).toHaveLength(0);
  });

  it("sends a batch at most every 5 s, and nothing before", async () => {
    await fresh();
    click();
    await vi.advanceTimersByTimeAsync(HEATMAP_FLUSH_MS - 1);
    expect(sendPieceMock).not.toHaveBeenCalled();
    click();
    await vi.advanceTimersByTimeAsync(1);
    expect(sendPieceMock).toHaveBeenCalledTimes(1);
    expect(sendPieceMock.mock.calls[0]![4]).toBe(false); // a timed batch is a plain fetch
    expect(sent()[0]!.events.filter((e) => e.type === "click")).toHaveLength(2);
    // the next event starts a new window
    click();
    await vi.advanceTimersByTimeAsync(HEATMAP_FLUSH_MS - 1);
    expect(sendPieceMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sendPieceMock).toHaveBeenCalledTimes(2);
  });

  it("a batch holds at most 200 events", async () => {
    await fresh();
    for (let i = 0; i < 450; i++) click();
    await vi.advanceTimersByTimeAsync(HEATMAP_FLUSH_MS);
    expect(sendPieceMock).toHaveBeenCalledTimes(1);
    expect(sent()[0]!.events.length).toBeLessThanOrEqual(200);
  });

  it("flushes on pagehide, before the 5 s are up, with the maximum scroll depth", async () => {
    Object.defineProperty(document.documentElement, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 500, configurable: true });
    Object.defineProperty(window, "scrollY", { value: 0, configurable: true, writable: true });
    await fresh();
    click();
    window.scrollY = 750;
    window.dispatchEvent(new Event("scroll"));
    window.scrollY = 100;
    window.dispatchEvent(new Event("scroll")); // a shallower scroll never lowers the maximum
    window.dispatchEvent(new Event("pagehide"));

    expect(sendPieceMock).toHaveBeenCalledTimes(1);
    expect(sendPieceMock.mock.calls[0]![4]).toBe(true); // a pagehide send may use keepalive
    const scroll = sent()[0]!.events.find((e) => e.type === "scroll")!;
    expect(scroll.scrollPct).toBe(63); // (750 + 500) / 2000
    expect(scroll.url).toBe("/orders/:id");
  });

  it("flushes a page's scroll depth when the path changes, filed under the old path", async () => {
    Object.defineProperty(document.documentElement, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 500, configurable: true });
    Object.defineProperty(window, "scrollY", { value: 0, configurable: true, writable: true });
    await fresh();
    window.scrollY = 250;
    window.dispatchEvent(new Event("scroll"));
    window.history.pushState(null, "", "/pricing");
    window.dispatchEvent(new Event("popstate"));
    await vi.advanceTimersByTimeAsync(HEATMAP_FLUSH_MS);

    const scrolls = sent().flatMap((p) => p.events).filter((e) => e.type === "scroll");
    expect(scrolls.map((e) => [e.url, e.scrollPct])).toContainEqual(["/orders/:id", 75]);
  });

  it("after consent is withdrawn nothing is queued or sent, and a queued batch is dropped; granting again resumes", async () => {
    await fresh();
    click(); // queued while consent still holds
    consent = false;
    click();
    await vi.advanceTimersByTimeAsync(HEATMAP_FLUSH_MS);
    window.dispatchEvent(new Event("pagehide"));
    expect(sendPieceMock).not.toHaveBeenCalled();

    consent = true;
    click();
    await vi.advanceTimersByTimeAsync(HEATMAP_FLUSH_MS);
    expect(sendPieceMock).toHaveBeenCalledTimes(1);
    expect(sent()[0]!.events.filter((e) => e.type === "click")).toHaveLength(1);
  });
});
