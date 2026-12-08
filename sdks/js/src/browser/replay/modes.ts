// The `errors` and `sample` modes (spec §3) and the GlitchTip link. Runs inside the recorder chunk,
// once per page, after start.ts picked the page and got the visit token.
//
// `errors`: rrweb runs with a full snapshot every `before_error`; the events since the
// second-to-last snapshot stay in memory and nothing is sent. The first error the errors module
// reports (link.ts, after scrubbing, dedupe and the event filters) sends that buffer, recording
// goes on for `after_error` and that is sent too; one more error inside the window extends it once.
// Then the recorder stops for the rest of the page.
// `sample`: a piece every 10 s (sooner at 200 events) and on `pagehide`; stops at `max_length`.
//
// `errors` keeps at most BUFFER_MAX_EVENTS events or about BUFFER_MAX_BYTES of JSON (ruling R-t): a
// segment that grows past its share forces an early checkout, and the older segment is dropped
// when the two together are over the cap. A very busy page keeps less than `before_error`.
//
// Every piece goes through one pacer: pieces, heatmap batches and the visit token share one budget
// of PACE_LIMIT requests in any rolling minute (pace.ts; the tunnel's replay bucket is 20), a
// bounded queue that drops the oldest piece without a full snapshot first,
// and a strictly increasing `payload.timestamp` (Umami uses it as the chunk index). Withdrawn
// consent ends recording for the page: buffers and the queue are dropped, nothing resumes.

import { setErrorReportedHandler } from "./link.js";
import { recordMasked, type MaskedRecorder } from "./masked.js";
import { MAX_PIECE_EVENTS, sendPiece } from "./piece.js";
import { FRAGMENT_TYPE, splitIntoPieces, type RrwebEvent } from "./pieces.js";
import { nextSlotIn, takeSlot } from "./pace.js";
import type { RecorderContext } from "./recorder.js";

export { PACE_LIMIT, PACE_WINDOW_MS } from "./pace.js";
export const SAMPLE_PIECE_MS = 10_000;
export const MAX_QUEUED_PIECES = 24;
/** The `errors` buffer's cap (ruling R-t), whichever comes first. */
export const BUFFER_MAX_EVENTS = 5000;
export const BUFFER_MAX_BYTES = 5_000_000;
/** A segment that grows past this share of the cap (after its snapshot) forces a checkout early. */
const SEGMENT_SHARE = 0.4;
/** A checkout interval below this would snapshot the page in a tight loop. */
const MIN_CHECKOUT_MS = 1000;

const FULL_SNAPSHOT = 2;

/** The visit id from Umami's cache token (a plain signed JWT; its payload carries `visitId`). */
export function visitIdFromToken(token: string): string | undefined {
  try {
    const part = token.split(".")[1];
    if (!part) return undefined;
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const id = (JSON.parse(atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4))) as { visitId?: unknown }).visitId;
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Umami's replay page for this visit: `<viewerUrl>/<visitId>` (its replays are keyed by visit id). */
export function replayUrlFor(context: RecorderContext): string | undefined {
  const viewer = context.settings.umami?.viewerUrl;
  const visitId = visitIdFromToken(context.token);
  if (!viewer || !visitId) return undefined;
  return `${viewer.replace(/\/+$/, "")}/${encodeURIComponent(visitId)}`;
}

interface Pacer {
  /** `onPageHide`: a pagehide flush; what it sends at once may use keepalive (piece.ts's budget). */
  push(pieces: RrwebEvent[][], onPageHide?: boolean): void;
  clear(): void;
}

const hasSnapshot = (piece: RrwebEvent[]): boolean => piece.some((e) => e.type === FULL_SNAPSHOT || e.type === FRAGMENT_TYPE);

function createPacer(context: RecorderContext): Pacer {
  let queue: { events: RrwebEvent[]; snapshot: boolean }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastTimestamp = 0;

  const drain = (onPageHide = false): void => {
    timer = undefined;
    const now = Date.now();
    while (queue.length > 0) {
      if (!context.allowed()) {
        queue = [];
        return;
      }
      if (!takeSlot(now)) break;
      const piece = queue.shift()!;
      lastTimestamp = Math.max(lastTimestamp + 1, Math.floor(now / 1000));
      sendPiece("record", { events: piece.events, timestamp: lastTimestamp }, context.token, context.config, onPageHide);
    }
    if (queue.length > 0) timer = setTimeout(() => drain(), Math.max(1, nextSlotIn(now)));
  };

  return {
    push(pieces, onPageHide = false) {
      for (const events of pieces) queue.push({ events, snapshot: hasSnapshot(events) });
      while (queue.length > MAX_QUEUED_PIECES) {
        const plain = queue.findIndex((q) => !q.snapshot);
        queue.splice(plain >= 0 ? plain : 0, 1);
      }
      if (timer === undefined) drain(onPageHide);
    },
    clear() {
      queue = [];
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

/** Starts the page's mode. Never throws. Returns a function that stops everything (tests use it). */
export function startModes(context: RecorderContext): () => void {
  try {
    const mode = context.settings.replay.mode;
    if (mode === "errors") return errorsMode(context);
    if (mode === "sample") return sampleMode(context);
  } catch {
    // Recording never throws into the app.
  }
  return () => undefined;
}

function record(context: RecorderContext, onEvents: (events: RrwebEvent[], bytes: number) => void): MaskedRecorder {
  return recordMasked({ hide: context.settings.replay.hide, anonymize: context.config.anonymize }, onEvents);
}

function errorsMode(context: RecorderContext): () => void {
  const { beforeErrorMs, afterErrorMs } = context.settings.replay;
  const url = replayUrlFor(context);
  const pacer = createPacer(context);
  let state: "buffering" | "window" | "done" = "buffering";
  let extended = false;
  let withdrawn = false;
  let previous: RrwebEvent[] = [];
  let current: RrwebEvent[] = [];
  // Sizes for the cap: each segment's events and bytes, and what the current one grew by after its snapshot.
  let previousSize = { events: 0, bytes: 0 };
  let currentSize = { events: 0, bytes: 0 };
  let growth = { events: 0, bytes: 0 };
  let recorder: MaskedRecorder | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let checkoutTimer: ReturnType<typeof setInterval> | undefined;

  const teardown = (): void => {
    state = "done";
    clearInterval(checkoutTimer);
    if (closeTimer !== undefined) clearTimeout(closeTimer);
    window.removeEventListener("pagehide", onPageHide);
    setErrorReportedHandler(undefined);
    recorder?.stop();
  };
  /** Consent withdrawn: nothing more is queued or sent, and nothing resumes on this page. */
  const withdraw = (): void => {
    withdrawn = true;
    teardown();
    previous = [];
    current = [];
    pacer.clear();
  };
  /** A checkout starts a new segment; the buffer is always the last two (from the second-to-last snapshot). */
  const rotate = (): void => {
    previous = current;
    previousSize = currentSize;
    current = [];
    currentSize = { events: 0, bytes: 0 };
    growth = { events: 0, bytes: 0 };
    recorder?.checkout();
  };
  /** Ruling R-t: never more than the cap in memory, whatever the page does between checkouts. */
  const enforceCap = (): void => {
    if (previous.length > 0 && (previousSize.events + currentSize.events > BUFFER_MAX_EVENTS || previousSize.bytes + currentSize.bytes > BUFFER_MAX_BYTES)) {
      previous = [];
      previousSize = { events: 0, bytes: 0 };
    }
    if (growth.events > BUFFER_MAX_EVENTS * SEGMENT_SHARE || growth.bytes > BUFFER_MAX_BYTES * SEGMENT_SHARE) rotate();
  };
  const flushWindow = (onPageHide = false): void => {
    const events = current;
    current = [];
    if (events.length > 0) pacer.push(splitIntoPieces(events), onPageHide);
  };
  const close = (): void => {
    if (state !== "window") return;
    teardown();
    flushWindow();
  };
  const onPageHide = (): void => {
    if (state === "window") flushWindow(true);
  };

  recorder = record(context, (events, bytes) => {
    if (state === "done") return;
    if (!context.allowed()) return withdraw();
    current.push(...events);
    if (state === "window") {
      if (current.length >= MAX_PIECE_EVENTS) flushWindow();
      return;
    }
    currentSize = { events: currentSize.events + events.length, bytes: currentSize.bytes + bytes };
    // A segment's own snapshot is not growth: a page bigger than the share must not checkout in a loop.
    if (!events.some((e) => e.type === FULL_SNAPSHOT)) growth = { events: growth.events + events.length, bytes: growth.bytes + bytes };
    enforceCap();
  });
  if (withdrawn) {
    recorder.stop(); // consent was gone during the first snapshot
    return withdraw;
  }

  checkoutTimer = setInterval(() => {
    if (state !== "buffering") return;
    if (!context.allowed()) return withdraw();
    rotate();
  }, Math.max(beforeErrorMs, MIN_CHECKOUT_MS));

  window.addEventListener("pagehide", onPageHide);

  setErrorReportedHandler(() => {
    if (state === "done") return {};
    if (!context.allowed()) {
      withdraw();
      return {};
    }
    if (state === "buffering") {
      state = "window";
      clearInterval(checkoutTimer);
      const buffer = previous.concat(current);
      previous = [];
      current = [];
      previousSize = currentSize = growth = { events: 0, bytes: 0 };
      // Split and queued after the error event has left: the error report is never delayed.
      setTimeout(() => {
        if (!withdrawn && context.allowed()) pacer.push(splitIntoPieces(buffer));
      }, 0);
      closeTimer = setTimeout(close, afterErrorMs);
    } else if (!extended) {
      extended = true;
      if (closeTimer !== undefined) clearTimeout(closeTimer);
      closeTimer = setTimeout(close, afterErrorMs);
    }
    return url ? { replayUrl: url } : {};
  });

  return withdraw;
}

function sampleMode(context: RecorderContext): () => void {
  const url = replayUrlFor(context);
  const pacer = createPacer(context);
  let done = false;
  let pending: RrwebEvent[] = [];
  let recorder: MaskedRecorder | undefined;
  let pieceTimer: ReturnType<typeof setInterval> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;

  const flush = (onPageHide = false): void => {
    const events = pending;
    pending = [];
    if (events.length > 0) pacer.push(splitIntoPieces(events), onPageHide);
  };
  const onPageHide = (): void => flush(true);
  const teardown = (): void => {
    done = true;
    clearInterval(pieceTimer);
    clearTimeout(maxTimer);
    window.removeEventListener("pagehide", onPageHide);
    setErrorReportedHandler(undefined);
    recorder?.stop();
  };
  const withdraw = (): void => {
    teardown();
    pending = [];
    pacer.clear();
  };

  recorder = record(context, (events) => {
    if (done) return;
    if (!context.allowed()) return withdraw();
    pending.push(...events);
    if (pending.length >= MAX_PIECE_EVENTS) flush();
  });
  if (done) {
    recorder.stop(); // consent was gone during the first snapshot
    return withdraw;
  }

  pieceTimer = setInterval(() => {
    if (!context.allowed()) return withdraw();
    flush();
  }, SAMPLE_PIECE_MS);
  maxTimer = setTimeout(() => {
    teardown();
    if (context.allowed()) flush();
  }, context.settings.replay.maxLengthMs);
  window.addEventListener("pagehide", onPageHide);

  // While the page is being recorded, its errors link to the recording.
  setErrorReportedHandler(() => (!done && url && context.allowed() ? { replayUrl: url } : {}));

  return withdraw;
}
