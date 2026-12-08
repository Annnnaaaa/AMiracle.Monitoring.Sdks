// @vitest-environment happy-dom
// The `errors` and `sample` modes, with fake timers. The masked recorder is replaced by a fake that
// emits a Meta + FullSnapshot pair at start and on every checkout, and one incremental event when the
// test asks (masking itself is masked.test.ts's job); sendPiece is a spy, one call per `r` request.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anonymizeUrl } from "../../../src/core/anonymize.js";

const { sendPieceMock, fake } = vi.hoisted(() => {
  const fake = {
    emit: undefined as undefined | ((events: { type: number | string; timestamp: number; data?: unknown }[], bytes?: number) => void),
    checkouts: 0,
    stopped: false,
    starts: 0,
  };
  return { sendPieceMock: vi.fn(), fake };
});
vi.mock("../../../src/browser/replay/piece.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../../src/browser/replay/piece.js")>()), sendPiece: sendPieceMock }));
vi.mock("../../../src/browser/replay/masked.js", () => ({
  // `bytes` is what the real recorder reports with each batch (its size); a test may claim a size.
  recordMasked: (_settings: unknown, emit: (events: { type: number | string; timestamp: number; data?: unknown }[], bytes: number) => void) => {
    fake.starts++;
    fake.stopped = false;
    const snapshot = () => emit([{ type: 4, timestamp: Date.now(), data: { href: "/" } }, { type: 2, timestamp: Date.now(), data: { node: {} } }], 100);
    fake.emit = (events, bytes) => {
      if (!fake.stopped) emit(events, bytes ?? JSON.stringify(events).length);
    };
    snapshot();
    return {
      stop() {
        fake.stopped = true;
      },
      checkout() {
        if (fake.stopped) return;
        fake.checkouts++;
        snapshot();
      },
    };
  },
}));

import { onErrorReported } from "../../../src/browser/replay/link.js";
import { resetHeatmapsForTests, startHeatmaps } from "../../../src/browser/replay/heatmaps.js";
import { BUFFER_MAX_BYTES, BUFFER_MAX_EVENTS, MAX_QUEUED_PIECES, PACE_LIMIT, PACE_WINDOW_MS, SAMPLE_PIECE_MS, startModes, visitIdFromToken } from "../../../src/browser/replay/modes.js";
import { resetPaceForTests } from "../../../src/browser/replay/pace.js";
import { getVisitToken } from "../../../src/browser/replay/visit.js";
import type { RecorderContext } from "../../../src/browser/replay/recorder.js";
import type { ClientSettings, ReplayConfig } from "../../../src/browser/replay/settings.js";

const VISIT = "5c4f6a8e-1d2b-4c3d-9e8f-0a1b2c3d4e5f";
const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const TOKEN = `${b64url('{"alg":"HS256","typ":"JWT"}')}.${b64url(JSON.stringify({ websiteId: "w", sessionId: "s", visitId: VISIT, iat: 1, type: "cache" }))}.sig`;
const VIEWER = "https://stats.example/websites/w1/replays";

const config: ReplayConfig = { transport: "tunnel", tunnel: "/_m", anonymize: (u) => anonymizeUrl(u), respectDoNotTrack: true };

function settings(replay: Partial<ClientSettings["replay"]>): ClientSettings {
  return {
    replay: { mode: "errors", share: 1, beforeErrorMs: 60_000, afterErrorMs: 30_000, maxLengthMs: 900_000, hide: [], ...replay },
    heatmaps: { enabled: false, share: 0 },
    umami: { viewerUrl: VIEWER },
  };
}

type Sent = { events: { type: number | string; timestamp: number; data?: unknown }[]; timestamp: number; at: number; onPageHide: boolean };
let sent: Sent[] = [];

/** An incremental event every second, stamped with the time, while the recorder runs. */
function tickEvents(): void {
  setInterval(() => fake.emit?.([{ type: 3, timestamp: Date.now(), data: { source: 0 } }]), 1000);
}

let consent = true;
let stop = () => {};
function start(replay: Partial<ClientSettings["replay"]>, extra: Partial<RecorderContext> = {}): void {
  const context: RecorderContext = { settings: settings(replay), token: TOKEN, config, allowed: () => consent, ...extra };
  stop = startModes(context);
}

const report = () => onErrorReported({});

describe("replay modes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
    sent = [];
    sendPieceMock.mockReset();
    sendPieceMock.mockImplementation((_type, payload, _token, _config, onPageHide = false) => sent.push({ ...payload, at: Date.now(), onPageHide }));
    fake.checkouts = 0;
    fake.starts = 0;
    consent = true;
    resetPaceForTests();
  });
  afterEach(() => {
    stop();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  describe("errors mode", () => {
    it("sends nothing for 10 minutes without an error", async () => {
      start({});
      tickEvents();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(sendPieceMock).not.toHaveBeenCalled();
    });

    it("takes a full snapshot every before_error and buffers from the second-to-last one", async () => {
      const t0 = Date.now();
      start({});
      tickEvents();
      await vi.advanceTimersByTimeAsync(150_000);
      expect(fake.checkouts).toBe(2); // at 60 s and 120 s
      report();
      await vi.advanceTimersByTimeAsync(0);
      const buffer = sent.flatMap((p) => p.events);
      expect(buffer[0]!.type).toBe(4);
      expect(buffer[1]!.type).toBe(2);
      expect(buffer[1]!.timestamp).toBe(t0 + 60_000); // the second-to-last snapshot
      expect(buffer.filter((e) => e.type === 2)).toHaveLength(2); // 60 s and 120 s, not the start one
      expect(buffer.at(-1)!.timestamp - buffer[0]!.timestamp).toBeGreaterThanOrEqual(60_000);
      expect(Math.min(...buffer.map((e) => e.timestamp))).toBe(t0 + 60_000);
    });

    it("an error sends the buffer, records after_error more, sends that and stops", async () => {
      start({});
      tickEvents();
      await vi.advanceTimersByTimeAsync(90_000);
      const errorAt = Date.now();
      report();
      await vi.advanceTimersByTimeAsync(0);
      const bufferPieces = sent.length;
      expect(bufferPieces).toBeGreaterThan(0);
      expect(sent.flatMap((p) => p.events).every((e) => e.timestamp <= errorAt)).toBe(true);

      await vi.advanceTimersByTimeAsync(30_000 - 1);
      expect(sent).toHaveLength(bufferPieces);
      await vi.advanceTimersByTimeAsync(1);
      const after = sent.slice(bufferPieces).flatMap((p) => p.events);
      expect(after.length).toBeGreaterThanOrEqual(29);
      expect(after.every((e) => e.timestamp > errorAt && e.timestamp <= errorAt + 30_000)).toBe(true);
      expect(fake.stopped).toBe(true);

      const total = sent.length;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(sent).toHaveLength(total);
      expect(fake.checkouts).toBe(1); // no checkouts after the error
    });

    it("a second error inside the window extends it once, a third does not", async () => {
      start({});
      tickEvents();
      await vi.advanceTimersByTimeAsync(10_000);
      report(); // window until 40 s
      await vi.advanceTimersByTimeAsync(20_000);
      report(); // extends to 60 s
      await vi.advanceTimersByTimeAsync(20_000);
      report(); // at 50 s: no further extension
      await vi.advanceTimersByTimeAsync(10_000 - 1);
      expect(fake.stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.stopped).toBe(true);
      const last = Math.max(...sent.flatMap((p) => p.events).map((e) => e.timestamp));
      expect(last).toBeGreaterThanOrEqual(new Date("2026-11-28T10:00:59Z").getTime());
      expect(last).toBeLessThanOrEqual(new Date("2026-11-28T10:01:00Z").getTime());
    });

    it("the error carries replay = <viewerUrl>/<visit id>; errors after the window carry none", async () => {
      start({});
      await vi.advanceTimersByTimeAsync(5_000);
      expect(report()).toEqual({ replayUrl: `${VIEWER}/${VISIT}` });
      expect(report()).toEqual({ replayUrl: `${VIEWER}/${VISIT}` }); // inside the window
      await vi.advanceTimersByTimeAsync(30_000);
      expect(report()).toEqual({});
    });

    it("500 errors in a loop: one buffer send, one extension, at most 20 r requests a minute (Review Focus 4)", async () => {
      start({});
      // A buffer of many pieces: 4000 incrementals since the second-to-last snapshot.
      await vi.advanceTimersByTimeAsync(60_000);
      for (let i = 0; i < 4000; i++) fake.emit!([{ type: 3, timestamp: Date.now(), data: { i } }]);
      const results = Array.from({ length: 500 }, () => report());
      expect(results.every((r) => r.replayUrl === `${VIEWER}/${VISIT}`)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent.length).toBeLessThanOrEqual(PACE_LIMIT);
      // The window was extended once (30 s + 30 s from the loop, which takes no time: ends at +30 s).
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fake.stopped).toBe(true);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      // In every rolling minute, at most PACE_LIMIT (< 20, the tunnel's replay bucket).
      for (const s of sent) expect(sent.filter((o) => o.at >= s.at && o.at < s.at + PACE_WINDOW_MS).length).toBeLessThanOrEqual(PACE_LIMIT);
      // One buffer send: its two segments (start and the 60 s checkout), each event once.
      const events = sent.flatMap((p) => p.events);
      expect(events.filter((e) => e.type === 2)).toHaveLength(2);
      expect(sent[0]!.events[1]!.type).toBe(2);
      const ids = events.filter((e) => e.type === 3).map((e) => (e.data as { i: number }).i);
      expect(new Set(ids).size).toBe(ids.length);
      // The queue is bounded: what did not fit was dropped, never retried.
      expect(sent.length).toBeLessThanOrEqual(MAX_QUEUED_PIECES + PACE_LIMIT);
    });

    it("the buffer keeps at most 5,000 events: an early checkout, the older segment dropped (ruling R-t)", async () => {
      start({});
      await vi.advanceTimersByTimeAsync(1_000);
      for (let i = 0; i < 12_000; i++) fake.emit!([{ type: 3, timestamp: Date.now(), data: { i } }]);
      expect(fake.checkouts).toBeGreaterThan(0); // forced: the 60 s checkout is far away
      report();
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      const buffer = sent.flatMap((p) => p.events);
      expect(buffer.length).toBeLessThanOrEqual(BUFFER_MAX_EVENTS);
      expect(buffer[1]!.type).toBe(2); // still starts at a full snapshot
      const ids = buffer.filter((e) => e.type === 3).map((e) => (e.data as { i: number }).i);
      expect(ids.at(-1)).toBe(11_999); // the newest events are the ones kept
      expect(ids.length).toBeGreaterThan(BUFFER_MAX_EVENTS * 0.4);
    });

    it("the buffer keeps at most about 5 MB, by the sizes the recorder reports (ruling R-t)", async () => {
      start({});
      await vi.advanceTimersByTimeAsync(1_000);
      const MB = 1_000_000;
      for (let i = 0; i < 20; i++) fake.emit!([{ type: 3, timestamp: Date.now(), data: { i } }], MB);
      expect(fake.checkouts).toBeGreaterThan(0);
      report();
      await vi.advanceTimersByTimeAsync(60_000);
      const kept = sent.flatMap((p) => p.events).filter((e) => e.type === 3);
      expect(kept.length * MB).toBeLessThanOrEqual(BUFFER_MAX_BYTES);
      expect(kept.length).toBeGreaterThan(0);
      expect((kept.at(-1)!.data as { i: number }).i).toBe(19);
    });

    it("a snapshot bigger than the cap's share does not checkout in a loop", async () => {
      start({});
      await vi.advanceTimersByTimeAsync(1_000);
      fake.emit!([{ type: 2, timestamp: Date.now(), data: { node: {} } }], 4_000_000);
      for (let i = 0; i < 100; i++) fake.emit!([{ type: 3, timestamp: Date.now(), data: { i } }], 100);
      expect(fake.checkouts).toBe(0);
    });

    it("an extension in the loop: the second error extends, later ones do not", async () => {
      start({});
      await vi.advanceTimersByTimeAsync(1_000);
      report();
      await vi.advanceTimersByTimeAsync(10_000);
      for (let i = 0; i < 500; i++) report(); // the first of these extends to +40 s
      await vi.advanceTimersByTimeAsync(30_000 - 1);
      expect(fake.stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.stopped).toBe(true);
    });

    it("payload timestamps strictly increase", async () => {
      start({});
      await vi.advanceTimersByTimeAsync(60_000);
      for (let i = 0; i < 1000; i++) fake.emit!([{ type: 3, timestamp: Date.now(), data: { i } }]);
      report();
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      const stamps = sent.map((p) => p.timestamp);
      expect(stamps.length).toBeGreaterThan(1);
      for (let i = 1; i < stamps.length; i++) expect(stamps[i]!).toBeGreaterThan(stamps[i - 1]!);
    });

    it("withdrawn consent: nothing is sent, no tag, and nothing resumes on the page", async () => {
      start({});
      tickEvents();
      await vi.advanceTimersByTimeAsync(30_000);
      consent = false;
      expect(report()).toEqual({});
      consent = true;
      expect(report()).toEqual({});
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(sendPieceMock).not.toHaveBeenCalled();
      expect(fake.stopped).toBe(true);
    });

    it("consent withdrawn after the error drops the queue", async () => {
      start({});
      await vi.advanceTimersByTimeAsync(60_000);
      for (let i = 0; i < 6000; i++) fake.emit!([{ type: 3, timestamp: Date.now(), data: { i } }]);
      report();
      await vi.advanceTimersByTimeAsync(0);
      const first = sent.length;
      expect(first).toBe(PACE_LIMIT);
      consent = false;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(sent).toHaveLength(first);
    });

    it("on pagehide inside the window the recorded part leaves at once", async () => {
      start({});
      tickEvents();
      await vi.advanceTimersByTimeAsync(5_000);
      report();
      await vi.advanceTimersByTimeAsync(10_000);
      const before = sent.length;
      expect(before).toBeGreaterThan(0);
      expect(sent.every((p) => !p.onPageHide)).toBe(true); // the buffer sent on the error: plain fetches
      window.dispatchEvent(new Event("pagehide"));
      expect(sent.length).toBeGreaterThan(before);
      expect(sent.slice(before).every((p) => p.onPageHide)).toBe(true); // what pagehide starts may use keepalive
    });

    it("pieces sent on an error and at the window's end are not pagehide (keepalive) sends", async () => {
      start({});
      tickEvents();
      await vi.advanceTimersByTimeAsync(70_000);
      report();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(sent.length).toBeGreaterThan(1);
      expect(sent.every((p) => !p.onPageHide)).toBe(true);
    });

    it("no viewer URL or no visit id in the token: the replay is sent, the error carries no tag", async () => {
      start({}, { token: "not-a-jwt" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(report()).toEqual({});
      await vi.advanceTimersByTimeAsync(0);
      expect(sent.length).toBeGreaterThan(0);
    });
  });

  it("record pieces, heatmap batches and the token request share one budget: at most PACE_LIMIT a minute (ruling R-s)", async () => {
    resetHeatmapsForTests();
    const bucket: { kind: string; at: number }[] = [];
    sendPieceMock.mockImplementation((type: string) => bucket.push({ kind: type, at: Date.now() }));
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        bucket.push({ kind: "v", at: Date.now() });
        return Promise.resolve(new Response(JSON.stringify({ cache: TOKEN }), { status: 200 }));
      }),
    );
    try {
      expect(await getVisitToken(config)).toBe(TOKEN);
      const stopHeatmaps = startHeatmaps(settings({}), TOKEN, config, () => true);
      // A click every 200 ms for three minutes: a heatmap batch every 5 s on its own.
      const clicks = setInterval(() => {
        const event = new MouseEvent("click", { bubbles: true, clientX: 1, clientY: 1, button: 0 });
        Object.defineProperty(event, "isTrusted", { value: true });
        document.body.dispatchEvent(event);
      }, 200);
      start({});
      await vi.advanceTimersByTimeAsync(60_000);
      for (let i = 0; i < 4000; i++) fake.emit!([{ type: 3, timestamp: Date.now(), data: { i } }]); // a burst of record pieces
      report();
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      clearInterval(clicks);
      stopHeatmaps();
      await vi.advanceTimersByTimeAsync(2 * 60_000);

      expect(bucket.some((b) => b.kind === "record")).toBe(true);
      expect(bucket.some((b) => b.kind === "heatmap")).toBe(true);
      for (const b of bucket) expect(bucket.filter((o) => o.at >= b.at && o.at < b.at + PACE_WINDOW_MS).length, `minute from ${b.at}`).toBeLessThanOrEqual(PACE_LIMIT);
    } finally {
      vi.unstubAllGlobals();
      resetHeatmapsForTests();
    }
  });

  describe("sample mode", () => {
    it("sends a piece every 10 s and on pagehide", async () => {
      start({ mode: "sample" });
      tickEvents();
      await vi.advanceTimersByTimeAsync(SAMPLE_PIECE_MS - 1);
      expect(sent).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.events[1]!.type).toBe(2);
      await vi.advanceTimersByTimeAsync(SAMPLE_PIECE_MS);
      expect(sent).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(3_000);
      window.dispatchEvent(new Event("pagehide"));
      expect(sent).toHaveLength(3);
      expect(sent[2]!.events.length).toBeGreaterThanOrEqual(3);
      expect(sent.map((p) => p.onPageHide)).toEqual([false, false, true]);
    });

    it("sends sooner when a piece reaches 200 events", async () => {
      start({ mode: "sample" });
      for (let i = 0; i < 198; i++) fake.emit!([{ type: 3, timestamp: Date.now(), data: { i } }]);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.events).toHaveLength(200);
    });

    it("stops at max_length", async () => {
      start({ mode: "sample", maxLengthMs: 60_000 });
      tickEvents();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.stopped).toBe(true);
      const total = sent.length;
      expect(Math.max(...sent.flatMap((p) => p.events).map((e) => e.timestamp))).toBeLessThanOrEqual(new Date("2026-11-28T10:01:00Z").getTime());
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      window.dispatchEvent(new Event("pagehide"));
      expect(sent).toHaveLength(total);
    });

    it("errors while recording carry the tag, after max_length none", async () => {
      start({ mode: "sample", maxLengthMs: 60_000 });
      expect(report()).toEqual({ replayUrl: `${VIEWER}/${VISIT}` });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(report()).toEqual({});
    });
  });

  it.each(["errors", "sample"] as const)("%s: consent already gone at the first snapshot stops the recorder, sends nothing, tags nothing", async (mode) => {
    consent = false;
    expect(() => start({ mode })).not.toThrow();
    expect(fake.starts).toBe(1);
    expect(fake.stopped).toBe(true);
    consent = true;
    expect(report()).toEqual({});
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    window.dispatchEvent(new Event("pagehide"));
    expect(sendPieceMock).not.toHaveBeenCalled();
    expect(fake.checkouts).toBe(0);
  });

  it("visitIdFromToken reads Umami's cache token and refuses anything else", () => {
    expect(visitIdFromToken(TOKEN)).toBe(VISIT);
    expect(visitIdFromToken("abc")).toBeUndefined();
    expect(visitIdFromToken("a.!!!.c")).toBeUndefined();
    expect(visitIdFromToken(`a.${b64url('{"visitId":5}')}.c`)).toBeUndefined();
  });
});
