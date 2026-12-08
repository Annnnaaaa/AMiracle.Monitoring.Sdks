// How a replay or heatmap piece leaves the page (spec §4). Its own module, not part of transport.ts,
// so the gzip and limit code ships only in the lazily loaded replay chunk, never in first load.

/** Umami's limits per /api/record piece (and the tunnel's cap after gzip). */
export const MAX_PIECE_EVENTS = 200;
export const MAX_PIECE_BYTES = 1_000_000;
export const MAX_PIECE_GZIP_BYTES = 256 * 1024;
/** Browsers cap the bodies of all keepalive requests a page has in flight together at 64 KiB, and a
 *  request over that cap fails. Sentry's transport, the t/l/e/a beacons and traces share that quota,
 *  so replay takes keepalive only for sends a `pagehide` starts, and only within this small budget:
 *  error envelopes and analytics keep the rest. Every other piece is a plain fetch. */
export const KEEPALIVE_BUDGET = 16 * 1024;
let keepaliveInFlight = 0;

export interface PieceTarget {
  transport: "tunnel" | "direct";
  tunnel: string;
  umamiUrl?: string;
  umamiWebsiteId?: string;
}

async function gzip(text: string): Promise<Uint8Array | undefined> {
  const Compress = (globalThis as { CompressionStream?: new (format: "gzip") => ReadableWritablePair<Uint8Array, BufferSource> }).CompressionStream;
  if (!Compress) return undefined;
  const stream = new Blob([text]).stream().pipeThrough(new Compress("gzip"));
  return new Uint8Array(await new Response(stream as ReadableStream).arrayBuffer());
}

/**
 * Sends one replay or heatmap piece. `onPageHide`: the page is going away, so the request is
 * keepalive if it fits the replay's keepalive budget; otherwise (and always when false) a plain fetch. Never throws, never awaited, never retried. At most 200
 * events and 1,000,000 bytes of JSON, as Umami takes them; a larger piece is dropped.
 *
 * Tunnel: gzip (CompressionStream) to {tunnel}/r, the token in x-amiracle-visit, under 256 KB
 * compressed; with no CompressionStream nothing is sent. Direct: Umami's /api/record takes plain
 * JSON only (no gzip bodies), so the piece goes uncompressed with the website id and x-umami-cache.
 */
export function sendPiece(type: "record" | "heatmap", payload: { events: unknown[]; timestamp: number }, token: string, config: PieceTarget, onPageHide = false): void {
  void (async () => {
    try {
      if (payload.events.length === 0 || payload.events.length > MAX_PIECE_EVENTS) return;
      let url: string;
      let headers: Record<string, string>;
      let body: string | Uint8Array;
      if (config.transport === "tunnel") {
        const json = JSON.stringify({ type, payload });
        if (new Blob([json]).size > MAX_PIECE_BYTES) return;
        const zipped = await gzip(json);
        if (!zipped || zipped.byteLength > MAX_PIECE_GZIP_BYTES) return;
        url = `${config.tunnel}/r`;
        headers = { "content-type": "application/json", "content-encoding": "gzip", "x-amiracle-visit": token };
        body = zipped;
      } else {
        if (!config.umamiUrl || !config.umamiWebsiteId) return;
        const json = JSON.stringify({ type, payload: { website: config.umamiWebsiteId, ...payload } });
        if (new Blob([json]).size > MAX_PIECE_BYTES) return;
        url = `${config.umamiUrl.replace(/\/+$/, "")}/api/record`;
        headers = { "content-type": "application/json", "x-umami-cache": token };
        body = json;
      }
      const size = typeof body === "string" ? new Blob([body]).size : body.byteLength;
      const keepalive = onPageHide && keepaliveInFlight + size <= KEEPALIVE_BUDGET;
      if (keepalive) keepaliveInFlight += size;
      try {
        await fetch(url, { method: "POST", headers, body: body as BodyInit, keepalive });
      } finally {
        if (keepalive) keepaliveInFlight -= size;
      }
    } catch {
      // Telemetry never throws into the app, and a failed piece is not retried.
    }
  })();
}
