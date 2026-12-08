// The heatmap collector (spec §3 "Heatmaps"): no rrweb, no recorder chunk. Left clicks (trusted
// events only, as Umami's own recorder does) and the maximum scroll depth per page path, each with
// only the anonymized path plus positions and sizes. Batches leave at most every 5 seconds, at
// most 200 events each, and once more on `pagehide`; each batch takes a slot of the page's replay
// budget (pace.ts), shared with record pieces and the visit token. The event shapes are those Umami 3.4's
// /api/record accepts for `type: "heatmap"`.

import { routeKey } from "../navigation.js";
import { nextSlotIn, takeSlot } from "./pace.js";
import { MAX_PIECE_EVENTS, sendPiece } from "./piece.js";
import type { ClientSettings, ReplayConfig } from "./settings.js";

export const HEATMAP_FLUSH_MS = 5000;

let started = false;
let stopCurrent: (() => void) | undefined;

/** Starts the collector once per page. Returns a function that stops it again (tests use it; the page never does). */
export function startHeatmaps(_settings: ClientSettings, token: string, config: ReplayConfig, allowed: () => boolean): () => void {
  if (started) return () => undefined;
  started = true;

  const path = (): string => routeKey(config.anonymize(window.location.pathname));
  let queue: Record<string, unknown>[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const maxScroll = new Map<string, number>();
  let current = path();

  const size = () => {
    const root = document.documentElement;
    return {
      pageW: Math.max(root.scrollWidth, window.innerWidth),
      pageH: Math.max(root.scrollHeight, window.innerHeight),
      viewportW: window.innerWidth,
      viewportH: window.innerHeight,
    };
  };

  const flush = (onPageHide = false): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (queue.length === 0) return;
    if (!allowed()) {
      queue = []; // consent withdrawn: the queued batch is dropped, not sent
      return;
    }
    // The replay bucket's budget is shared with the token and record pieces (ruling R-s): no slot,
    // the batch waits (still at most one piece: push drops the rest) until one frees.
    if (!takeSlot()) {
      timer = setTimeout(() => flush(), Math.max(1, nextSlotIn()));
      return;
    }
    const events = queue;
    queue = [];
    sendPiece("heatmap", { events, timestamp: Math.floor(Date.now() / 1000) }, token, config, onPageHide);
  };

  const push = (event: Record<string, unknown>): void => {
    // A click storm cannot grow the queue past one piece; the rest of the window is dropped.
    if (!allowed() || queue.length >= MAX_PIECE_EVENTS) return;
    queue.push({ ...event, timestamp: Date.now() });
    timer ??= setTimeout(() => flush(), HEATMAP_FLUSH_MS);
  };

  const scrollEvent = (at: string): void => {
    const pct = maxScroll.get(at);
    maxScroll.delete(at);
    if (pct) push({ type: "scroll", url: at, scrollPct: pct, ...size() });
  };

  // Scroll depth belongs to the path it was reached on, flushed when the path changes.
  const checkPath = (): void => {
    const now = path();
    if (now === current) return;
    scrollEvent(current);
    current = now;
  };

  const onScroll = (): void => {
    checkPath();
    const { pageH, viewportH } = size();
    const pct = Math.min(100, Math.round(((window.scrollY + viewportH) / pageH) * 100));
    if (pct > (maxScroll.get(current) ?? 0)) maxScroll.set(current, pct);
  };

  const onClick = (event: MouseEvent): void => {
    if (!event.isTrusted || event.button !== 0) return;
    checkPath();
    push({
      type: "click",
      url: current,
      x: Math.round(event.clientX),
      y: Math.round(event.clientY),
      pageX: Math.round(event.pageX),
      pageY: Math.round(event.pageY),
      ...size(),
    });
  };

  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("popstate", checkPath);
  document.addEventListener("click", onClick, { capture: true, passive: true });
  const onPageHide = (): void => {
    checkPath();
    for (const at of [...maxScroll.keys()]) scrollEvent(at);
    flush(true);
  };
  window.addEventListener("pagehide", onPageHide);
  onScroll(); // what is already in view counts as reached

  stopCurrent = () => {
    window.removeEventListener("scroll", onScroll);
    window.removeEventListener("popstate", checkPath);
    document.removeEventListener("click", onClick, { capture: true });
    window.removeEventListener("pagehide", onPageHide);
    if (timer !== undefined) clearTimeout(timer);
    started = false;
  };
  return stopCurrent;
}

/** Test-only: stops the collector a page started, so the next test can start one again. */
export function resetHeatmapsForTests(): void {
  stopCurrent?.();
}
