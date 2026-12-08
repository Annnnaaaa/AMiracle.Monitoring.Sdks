// The tunnel never trusts a header a visitor can set themselves to pick their own IP (Review
// Focus 2, spec security boundary): a spoofed X-Forwarded-For must not be able to fake Umami's
// visitor hash. Preference order mirrors the platforms this package targets: the host's own
// trusted header (Vercel's x-real-ip, Cloudflare's cf-connecting-ip) comes first because only
// the edge platform itself sets it; x-forwarded-for is attacker-writable end to end, so only its
// first hop (the nearest proxy's view of the visitor) is used, and only when neither trusted
// header is present.

/**
 * A generic fallback for the visitor's IP, in the plan's own preference order: the platform's
 * own trusted header first, then only the first hop of `X-Forwarded-For`.
 *
 * This order is sound ONLY when whatever sits in front of this code -- a platform, a reverse
 * proxy, a load balancer -- itself overwrites `x-real-ip`/`cf-connecting-ip`/`x-forwarded-for`
 * on the way in, so a visitor cannot forge them. It is not a substitute for an adapter's own,
 * stronger trust decision: the Cloudflare Worker adapter (worker.ts) trusts only
 * `cf-connecting-ip`, because that is the one header Cloudflare itself guarantees; the Express
 * adapter (express.ts) does not call this at all, trusting `req.ip`/`req.socket.remoteAddress`
 * instead, because a header is not needed when the TCP peer address is available directly. Pass
 * an adapter's own resolved IP through `TunnelOptions.clientIp` to use it instead of this
 * fallback.
 */
export function clientIp(headers: Headers): string | undefined {
  const realIp = nonEmpty(headers.get("x-real-ip"));
  if (realIp) return realIp;

  const cfConnectingIp = nonEmpty(headers.get("cf-connecting-ip"));
  if (cfConnectingIp) return cfConnectingIp;

  const forwardedFor = headers.get("x-forwarded-for");
  if (forwardedFor) {
    const firstHop = nonEmpty(forwardedFor.split(",")[0]);
    if (firstHop) return firstHop;
  }

  return undefined;
}

function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}
