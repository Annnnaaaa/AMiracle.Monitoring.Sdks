// How every browser signal leaves the page: a POST that never throws into application code and
// never blocks it (global constraints, "telemetry never harms an app"). `fetch` with
// `keepalive: true` survives a navigation that starts just after the call; `navigator.sendBeacon`
// is used instead once the page is already on its way out (Review Focus 4: "the last batch of
// spans and vitals goes out with sendBeacon on pagehide/visibilitychange") -- a late `fetch`,
// even with `keepalive`, can be aborted by some browsers once the unload sequence has begun,
// while `sendBeacon` is purpose-built to survive it.
//
// `sendBeacon` cannot set any header beyond the body's own Content-Type (review fix: it was
// chosen on the hiding path regardless of `headers`, which silently dropped direct mode's
// `authorization: Bearer <publicKey>` -- every hide-time CLS/INP/final-LCP/last-span-batch post
// in direct mode was being sent with no auth and rejected by the gate). `needsHeaders` below is
// true the moment `headers` carries anything beyond `content-type`, which is exactly when a
// beacon would silently lose it: that path falls back to `fetch(..., { keepalive: true })`
// instead, even while the page is hiding -- `keepalive` is the part of `fetch` meant for
// exactly this case, headers or not.

/** Posts a small JSON/text body to `url`. Never throws, never awaited by the caller. Uses
 *  `sendBeacon` while the page is hiding, but only when `headers` needs nothing beyond
 *  `content-type` (the tunnel, which owns every credential server-side and needs no
 *  `authorization` header from the browser); otherwise falls back to `fetch` with `keepalive`. */
export function send(url: string, body: string, headers: Record<string, string> = {}): void {
  try {
    if (isPageHiding() && !needsHeaders(headers) && trySendBeacon(url, body, headers["content-type"] ?? "application/json")) return;
    void fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    // Telemetry never throws into the app (global constraints).
  }
}

/** The trace/vitals exporters' own flush-on-hide path: prefers `sendBeacon` the same way `send`
 *  does when `headers` allows it, falling back to `fetch` with `keepalive` -- both when headers
 *  are needed and when the beacon API is unavailable or refuses the payload (e.g. over its
 *  ~64 KB queue limit). */
export function sendFinal(url: string, body: string, headers: Record<string, string> = {}): void {
  try {
    if (!needsHeaders(headers) && trySendBeacon(url, body, headers["content-type"] ?? "application/json")) return;
    void fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, keepalive: true }).catch(
      () => undefined,
    );
  } catch {
    // Telemetry never throws into the app (global constraints).
  }
}

/** True when `headers` carries anything a beacon cannot set -- i.e. anything but `content-type`. */
function needsHeaders(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() !== "content-type");
}

function isPageHiding(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function trySendBeacon(url: string, body: string, contentType: string): boolean {
  if (typeof navigator === "undefined" || typeof navigator.sendBeacon !== "function") return false;
  try {
    const blob = typeof Blob !== "undefined" ? new Blob([body], { type: contentType }) : body;
    return navigator.sendBeacon(url, blob as BlobPart);
  } catch {
    return false;
  }
}
