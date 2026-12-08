// The replay and heatmap settings for this page load (spec §2 steps 3-5). Tunnel mode reads the
// tunnel's `GET {tunnel}/c`; direct mode reads the gate's `GET {ingestUrl}/v1/config` with the
// public key, the header the browser's direct OTLP export uses. Anything wrong -- a failed request,
// 3 seconds without an answer, JSON that is not the expected shape -- is `null`: no recording, no
// token request, nothing thrown. Nothing is stored; the caller keeps the result in memory.

import type { AnalyticsConfig } from "../analytics.js";

export interface ReplayConfig extends AnalyticsConfig {
  ingestUrl?: string;
  publicKey?: string;
}

export interface ClientSettings {
  replay: {
    mode: "off" | "errors" | "sample";
    share: number;
    beforeErrorMs: number;
    afterErrorMs: number;
    maxLengthMs: number;
    hide: string[];
  };
  heatmaps: { enabled: boolean; share: number };
  /** Umami's replay viewer for this website (the GlitchTip link). The website id is never read here. */
  umami?: { viewerUrl: string };
}

export const SETTINGS_TIMEOUT_MS = 3000;

const OFF: ClientSettings = { replay: { mode: "off", share: 0, beforeErrorMs: 0, afterErrorMs: 0, maxLengthMs: 0, hide: [] }, heatmaps: { enabled: false, share: 0 } };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const share = (v: unknown): number | undefined => (typeof v === "number" && v >= 0 && v <= 1 ? v : undefined);
const ms = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Checks the gate's JSON. An unknown mode counts as `off`; a malformed value is `null`. */
export function parseSettings(raw: unknown): ClientSettings | null {
  if (!isObject(raw) || !isObject(raw.replay)) return null;
  const r = raw.replay;
  const h = isObject(raw.heatmaps) ? raw.heatmaps : {};

  let replay = OFF.replay;
  if (r.mode === "errors" || r.mode === "sample") {
    const s = r.share === undefined ? 1 : share(r.share);
    const before = ms(r.beforeErrorMs);
    const after = ms(r.afterErrorMs);
    const max = ms(r.maxLengthMs);
    const hide = r.hide === undefined ? [] : r.hide;
    if (s === undefined || before === undefined || after === undefined || max === undefined) return null;
    if (!Array.isArray(hide) || !hide.every((x) => typeof x === "string")) return null;
    replay = { mode: r.mode, share: s, beforeErrorMs: before, afterErrorMs: after, maxLengthMs: max, hide };
  }

  let heatmaps = OFF.heatmaps;
  if (h.enabled === true) {
    const s = h.share === undefined ? 1 : share(h.share);
    if (s === undefined) return null;
    heatmaps = { enabled: true, share: s };
  }

  const settings: ClientSettings = { replay, heatmaps };
  if (isObject(raw.umami) && typeof raw.umami.viewerUrl === "string") {
    settings.umami = { viewerUrl: raw.umami.viewerUrl };
  }
  return settings;
}

export async function loadReplaySettings(config: ReplayConfig): Promise<ClientSettings | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SETTINGS_TIMEOUT_MS);
  try {
    let url: string;
    const headers: Record<string, string> = { accept: "application/json" };
    if (config.transport === "tunnel") {
      url = `${config.tunnel}/c`;
    } else {
      if (!config.ingestUrl || !config.publicKey) return null;
      url = `${config.ingestUrl.replace(/\/+$/, "")}/v1/config`;
      headers.authorization = `Bearer ${config.publicKey}`;
    }
    // The timeout covers reading the body too (a stalled body must not hang the page's start-up).
    const response = await fetch(url, { method: "GET", headers, signal: controller.signal });
    if (!response.ok) return null;
    return parseSettings(JSON.parse(await response.text()));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
