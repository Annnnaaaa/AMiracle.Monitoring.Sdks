// `GET /_m/c`: this app's replay and heatmap settings, as the ingest gate serves them
// (`GET /v1/config`, keyed like every other gate call). Kept in this server's memory -- one entry
// per process, because one tunnel serves one app and environment -- so visitors do not each cost
// the gate a request. (Lives here, not in core/settings.ts: that module is I/O-free by rule.)

import type { Settings } from "../core/settings.js";
import { fetchBounded, VISIT_TIMEOUT_MS, type FetchLike } from "./forward.js";

export const CONFIG_TTL_MS = 5 * 60_000;
export const FALLBACK_TTL_MS = 30_000;

/** What a browser gets when the gate cannot be reached: nothing is recorded. */
export const FALLBACK_CONFIG = JSON.stringify({ replay: { mode: "off" }, heatmaps: { enabled: false } });

export interface ServedConfig {
  json: string;
  /** Seconds the browser may cache it (also how long this server did). */
  maxAgeSeconds: number;
}

interface Entry extends ServedConfig {
  /** Which gate and key the entry answers for; a different one is a miss. */
  cacheKey: string;
  expires: number;
}

let entry: Entry | undefined;
let inflight: { cacheKey: string; promise: Promise<Entry> } | undefined;

/** For tests. */
export function resetConfigCache(): void {
  entry = undefined;
  inflight = undefined;
}

function fallback(cacheKey: string): Entry {
  return { cacheKey, json: FALLBACK_CONFIG, maxAgeSeconds: FALLBACK_TTL_MS / 1000, expires: Date.now() + FALLBACK_TTL_MS };
}

/** The browser never reads the website id (this server adds it to every piece), so it does not
 *  get it; `umami.viewerUrl` stays (the GlitchTip link, which itself names the website). */
function withoutWebsiteId(config: Record<string, unknown>): string {
  const umami = config.umami;
  if (typeof umami !== "object" || umami === null || Array.isArray(umami)) return JSON.stringify(config);
  const { websiteId: _dropped, ...rest } = umami as Record<string, unknown>;
  return JSON.stringify({ ...config, umami: rest });
}

async function load(settings: Settings, base: string, cacheKey: string, fetchImpl: FetchLike): Promise<Entry> {
  try {
    const result = await fetchBounded(
      fetchImpl,
      `${base}/v1/config`,
      { method: "GET", headers: { authorization: `Bearer ${settings.ingestKey}`, accept: "application/json" } },
      // A miss makes the visitor's request wait, so it shares /_m/v's 2 s bound whatever exportTimeoutMs says.
      Math.min(settings.exportTimeoutMs, VISIT_TIMEOUT_MS),
    );
    if (result.status !== 200) return fallback(cacheKey);
    const parsed: unknown = JSON.parse(result.text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fallback(cacheKey);
    return { cacheKey, json: withoutWebsiteId(parsed as Record<string, unknown>), maxAgeSeconds: CONFIG_TTL_MS / 1000, expires: Date.now() + CONFIG_TTL_MS };
  } catch {
    return fallback(cacheKey);
  }
}

/** The gate's JSON (without `umami.websiteId`), or the "off" fallback. Never throws. */
export async function getReplayConfig(settings: Settings, fetchImpl: FetchLike): Promise<ServedConfig> {
  if (!settings.enabled || !settings.ingestEndpoint || !settings.ingestKey) {
    return { json: FALLBACK_CONFIG, maxAgeSeconds: FALLBACK_TTL_MS / 1000 };
  }

  const base = settings.ingestEndpoint.toString().replace(/\/+$/, "");
  const cacheKey = `${base}|${settings.ingestKey}`;
  if (entry && entry.cacheKey === cacheKey && entry.expires > Date.now()) return entry;

  // Concurrent misses share one gate request.
  if (!inflight || inflight.cacheKey !== cacheKey) {
    const promise = load(settings, base, cacheKey, fetchImpl).then((loaded) => {
      entry = loaded;
      return loaded;
    });
    const mine = { cacheKey, promise };
    inflight = mine;
    void promise.finally(() => {
      if (inflight === mine) inflight = undefined;
    });
  }
  return inflight.promise;
}
