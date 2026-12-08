// @vitest-environment happy-dom
// The errors module's hook into replay (replay/link.ts) through the real Sentry SDK: an error that
// actually leaves gets tag `replay`, an error dropped by dedupe or the event filters starts nothing,
// and an error storm with replay on sends exactly as many error reports as with replay off.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCachedImplementation } from "@sentry/browser-utils";
import * as Sentry from "@sentry/browser";
import { anonymizeUrl } from "../../../src/core/anonymize.js";

const { sendPieceMock, fake } = vi.hoisted(() => ({
  sendPieceMock: vi.fn(),
  fake: { emit: undefined as undefined | ((events: { type: number; timestamp: number; data?: unknown }[]) => void) },
}));
vi.mock("../../../src/browser/replay/piece.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../../src/browser/replay/piece.js")>()), sendPiece: sendPieceMock }));
vi.mock("../../../src/browser/replay/masked.js", () => ({
  recordMasked: (_settings: unknown, emit: (events: { type: number; timestamp: number; data?: unknown }[], bytes: number) => void) => {
    let stopped = false;
    const snapshot = () => emit([{ type: 4, timestamp: Date.now() }, { type: 2, timestamp: Date.now(), data: { node: {} } }], 100);
    fake.emit = (events) => {
      if (!stopped) emit(events, JSON.stringify(events).length);
    };
    snapshot();
    return {
      stop: () => {
        stopped = true;
      },
      checkout: () => {
        if (!stopped) snapshot();
      },
    };
  },
}));

import { startErrors, REPLAY_TAG } from "../../../src/browser/errors.js";
import { setErrorReportedHandler } from "../../../src/browser/replay/link.js";
import { PACE_LIMIT, PACE_WINDOW_MS, startModes } from "../../../src/browser/replay/modes.js";
import { resetPaceForTests } from "../../../src/browser/replay/pace.js";

const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const VISIT = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0";
const TOKEN = `${b64url("{}")}.${b64url(JSON.stringify({ visitId: VISIT }))}.sig`;
const VIEWER = "https://stats.example/websites/w1/replays";

const errorsConfig = { app: "site", env: "prod", release: "1.0.0", transport: "tunnel" as const, tunnel: "/_m", anonymize: (u: string) => anonymizeUrl(u) };

let fetchMock: ReturnType<typeof vi.fn>;
let stopModes = () => {};

async function bodies(): Promise<string[]> {
  const out: string[] = [];
  for (const [url, init] of fetchMock.mock.calls as [string, RequestInit][]) {
    if (url !== "/_m/e") continue;
    const body = init.body as string | Blob;
    out.push(typeof body === "string" ? body : await body.text());
  }
  return out.filter((b) => b.includes('"exception"'));
}

function startReplayModes(): void {
  stopModes = startModes({
    settings: {
      replay: { mode: "errors", share: 1, beforeErrorMs: 60_000, afterErrorMs: 30_000, maxLengthMs: 900_000, hide: [] },
      heatmaps: { enabled: false, share: 0 },
      umami: { viewerUrl: VIEWER },
    },
    token: TOKEN,
    config: { transport: "tunnel", tunnel: "/_m", anonymize: (u) => anonymizeUrl(u), respectDoNotTrack: true },
    allowed: () => true,
  });
}

describe("errors -> replay link", () => {
  beforeEach(() => {
    resetPaceForTests();
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    fetchMock.toString = () => "function fetch() { [native code] }";
    vi.stubGlobal("fetch", fetchMock);
    clearCachedImplementation("fetch");
    sendPieceMock.mockReset();
  });
  afterEach(async () => {
    vi.useRealTimers();
    stopModes();
    setErrorReportedHandler(undefined);
    await Sentry.close(1000).catch(() => undefined);
    vi.unstubAllGlobals();
  });

  it("an error that leaves carries tag replay = <viewerUrl>/<visit id> and sends the buffer", async () => {
    startReplayModes();
    const handle = startErrors(errorsConfig)!;
    handle.captureError(new Error("boom"));
    await Sentry.flush(1000);
    const [body] = await bodies();
    expect(body).toContain(`"${REPLAY_TAG}":"${VIEWER}/${VISIT}"`);
    await new Promise((r) => setTimeout(r, 10));
    expect(sendPieceMock).toHaveBeenCalled();
  });

  it("without a recorder no tag is added", async () => {
    const handle = startErrors(errorsConfig)!;
    handle.captureError(new Error("boom"));
    await Sentry.flush(1000);
    const [body] = await bodies();
    expect(body).toBeDefined();
    expect(body).not.toContain(`"${REPLAY_TAG}":`);
  });

  it("an error dropped by dedupe or by the event filters triggers nothing", async () => {
    const seen = vi.fn(() => ({}));
    setErrorReportedHandler(seen);
    const handle = startErrors(errorsConfig)!;
    const same = () => new Error("same error");
    // Same message and same stack (one call site): Sentry's Dedupe drops the second.
    for (let i = 0; i < 2; i++) handle.captureError(same());
    handle.captureError(new Error("Script error.")); // the default event filters drop it
    await Sentry.flush(1000);
    expect(await bodies()).toHaveLength(1);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("500 errors in a loop: as many reports leave as with replay off, one buffer, paced r requests (Review Focus 4)", async () => {
    // Replay off.
    let handle = startErrors(errorsConfig)!;
    for (let i = 0; i < 500; i++) handle.captureError(new Error(`storm ${i}`));
    await Sentry.flush(5000);
    const off = (await bodies()).length;
    const requestsOff = fetchMock.mock.calls.length;
    await Sentry.close(1000);
    fetchMock.mockClear();
    clearCachedImplementation("fetch");

    // Replay on, with a buffer of many pieces.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    startReplayModes();
    await vi.advanceTimersByTimeAsync(61_000);
    for (let i = 0; i < 4000; i++) fake.emit!([{ type: 3, timestamp: Date.now(), data: { i } }]);
    handle = startErrors(errorsConfig)!;
    for (let i = 0; i < 500; i++) handle.captureError(new Error(`storm ${i}`));
    const flushed = Sentry.flush(5000);
    await vi.advanceTimersByTimeAsync(5000);
    await flushed;
    const on = await bodies();

    expect(off).toBeGreaterThan(0);
    expect(on.length).toBe(off); // replay drops and delays no error report
    expect(fetchMock.mock.calls.length).toBe(requestsOff); // and adds no request to the error path
    expect(on.every((b) => b.includes(`"${REPLAY_TAG}":"${VIEWER}/${VISIT}"`))).toBe(true);

    // The replay side: within the first minute at most PACE_LIMIT pieces (the tunnel bucket is 20).
    expect(sendPieceMock.mock.calls.length).toBeGreaterThan(0);
    expect(sendPieceMock.mock.calls.length).toBeLessThanOrEqual(PACE_LIMIT);
    await vi.advanceTimersByTimeAsync(PACE_WINDOW_MS - 5000 - 1);
    expect(sendPieceMock.mock.calls.length).toBeLessThanOrEqual(PACE_LIMIT);
    // One buffer send: its two segments' snapshots, each event once.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const events = sendPieceMock.mock.calls.flatMap((c) => (c[1] as { events: { type: number; data?: { i?: number } }[] }).events);
    expect(events.filter((e) => e.type === 2)).toHaveLength(2);
    const ids = events.filter((e) => e.type === 3).map((e) => e.data!.i);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
