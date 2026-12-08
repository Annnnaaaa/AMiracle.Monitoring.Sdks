// Umami's visit token (spec §4): pieces are accepted only with the `x-umami-cache` token for the
// visit. Asked for only once a page has decided to record; page views are never changed or delayed
// for it. Tunnel: `POST {tunnel}/v` with the page context the page view sends; the tunnel makes the
// `identify` call. Direct: the same `identify` (no `id`, no `data`, which writes no event) straight
// to Umami. `null` on any failure.

import { pageContext } from "../analytics.js";
import { takeSlot } from "./pace.js";
import { type ReplayConfig, SETTINGS_TIMEOUT_MS } from "./settings.js";

export async function getVisitToken(config: ReplayConfig): Promise<string | null> {
  // `/_m/v` counts in the tunnel's replay bucket: it takes a slot of the page's budget (ruling R-s).
  if (!takeSlot()) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SETTINGS_TIMEOUT_MS);
  try {
    const payload = pageContext(config);
    let url: string;
    let body: string;
    if (config.transport === "tunnel") {
      url = `${config.tunnel}/v`;
      body = JSON.stringify(payload);
    } else {
      if (!config.umamiUrl || !config.umamiWebsiteId) return null;
      url = `${config.umamiUrl.replace(/\/+$/, "")}/api/send`;
      body = JSON.stringify({ type: "identify", payload: { ...payload, website: config.umamiWebsiteId } });
    }
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: controller.signal });
    if (response.status !== 200) return null;
    const cache = (JSON.parse(await response.text()) as { cache?: unknown }).cache;
    return typeof cache === "string" && cache.length > 0 ? cache : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
