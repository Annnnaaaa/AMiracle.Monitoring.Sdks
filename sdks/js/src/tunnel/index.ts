// The first-party tunnel (spec §3): browsers post everything to this app's own server at
// `/_m/{t,l,e,a,r}`; the server forwards with ITS OWN credentials to the ingest gate, GlitchTip and
// Umami (forward.ts). This is a security boundary -- it must never be usable as a relay to an
// arbitrary destination, and it must never harm the page it serves: every forwarding call answers
// 204 (global constraints: "the tunnel answers 204 and forwards in the background"), the forward
// itself never throws, and a slow or dead backend cannot make the response wait on it.
// Two kinds answer with a body instead, because the browser needs it: `GET /_m/c` (this app's
// replay settings, from the gate, cached here) and `POST /_m/v` (Umami's visit token, the one kind
// that waits for its backend, at most 2 seconds). `r` carries replay pieces (gzip) to Umami.

import { resolveSettings, type Settings } from "../core/settings.js";
import { getReplayConfig } from "./config.js";
import { forwardToDestination, requestVisitToken, VISIT_TIMEOUT_MS, type FetchLike } from "./forward.js";
import { isRateLimited, isSameOrigin, DEFAULT_RATE_PER_MINUTE, DEFAULT_REPLAY_RATE_PER_MINUTE, replayRateLimiter } from "./guards.js";
import { clientIp } from "./ip.js";

export type { FetchLike } from "./forward.js";
export { clientIp } from "./ip.js";
export { isSameOrigin, isRateLimited, DEFAULT_RATE_PER_MINUTE, MAX_RATE_LIMIT_ENTRIES, RateLimiter } from "./guards.js";

// t, l, e, a go to the backends; c, v, r are the session-replay kinds: c = settings (GET), v = visit
// token (POST, answers with a body), r = replay/heatmap pieces (POST, gzip).
export type TunnelKind = "t" | "l" | "e" | "a" | "c" | "v" | "r";

const TUNNEL_KINDS: ReadonlySet<string> = new Set<TunnelKind>(["t", "l", "e", "a", "c", "v", "r"]);

export const DEFAULT_MAX_BYTES = 256 * 1024;

export interface TunnelOptions {
  /** This app's own settings. Defaults to `resolveSettings(process.env)` when omitted and
   *  `process.env` exists (Node, Next.js, Express); edge runtimes without `process` must pass
   *  this explicitly (worker.ts does). */
  settings?: Settings;
  /** Requests per minute allowed from one visitor IP (global constraints: "about 30"). */
  ratePerMinute?: number;
  /** Requests per minute per visitor for the replay kinds `v` and `r`, a bucket of their own
   *  (default 20); `t`, `l`, `e`, `a` and `c` use `ratePerMinute`. */
  replayRatePerMinute?: number;
  /** How long `/_m/v` waits for Umami (default 2000). */
  visitTimeoutMs?: number;
  /** Request body cap in bytes (global constraints: "256 KB per request"). */
  maxBytes?: number;
  /** Lets a serverless/edge host keep the forward alive after the response is sent
   *  (Cloudflare's `ctx.waitUntil`, Vercel's `after`-style hooks). Receives the forward promise,
   *  which never rejects. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Overrides the `fetch` used to forward, for tests. Defaults to the global `fetch`. */
  fetchImpl?: FetchLike;
  /**
   * The visitor's IP as THIS adapter resolved it, under whatever trust rule its own platform
   * actually supports (Vercel's `x-real-ip`, Cloudflare's `cf-connecting-ip`, Express's `req.ip`/
   * `req.socket.remoteAddress`, ...). Used for rate-limiting and forwarded to Umami. When
   * omitted, falls back to `clientIp(headers)` -- see that function's doc comment for why that
   * fallback is only sound behind a proxy that itself overwrites the headers it reads.
   */
  clientIp?: string;
}

/** Whether `kind` is one of the tunnel's fixed kinds. */
export function isTunnelKind(kind: string): kind is TunnelKind {
  return TUNNEL_KINDS.has(kind);
}

function noContent(status: number): Response {
  return new Response(null, { status });
}

function resolveSettingsFromEnv(): Settings {
  const env = typeof process !== "undefined" && process?.env ? (process.env as Record<string, string | undefined>) : {};
  return resolveSettings(env);
}

/**
 * Reads at most `maxBytes` of `request`'s body. Returns undefined -- "too large, drop it" -- the
 * moment that is known, whether from `Content-Length` up front or from the stream itself, so an
 * oversized body is never buffered in full (Review Focus 3).
 */
async function readBodyCapped(request: Request, maxBytes: number): Promise<Uint8Array | undefined> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) return undefined;
  }

  if (!request.body) {
    const buf = new Uint8Array(await request.arrayBuffer());
    return buf.byteLength > maxBytes ? undefined : buf;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** The kinds that insist on one method; t, l, e, a have always accepted whatever the route gives them. */
const REQUIRED_METHOD: Readonly<Record<string, string>> = { c: "GET", v: "POST", r: "POST" };

export type GuardCheck = { allowed: false; status: number } | { allowed: true; ip: string | undefined };

/**
 * The checks that need no body: a valid kind, same-origin, and the per-IP rate cap. This is
 * **stateful** -- it consumes one rate-limit slot for the resolved IP -- so call it exactly once
 * per request. `handleTunnel` calls it itself; an adapter that reads the request body on its own
 * (express.ts) calls this FIRST, before touching the body at all, so a request this rejects never
 * pays for reading or buffering it -- and must not also go through `handleTunnel` afterwards
 * (that would consume a second rate-limit slot for the same request).
 */
export function checkTunnelGuards(request: Request, kind: string, opts: TunnelOptions = {}): GuardCheck {
  if (!isTunnelKind(kind)) return { allowed: false, status: 404 };
  if (!isSameOrigin(request)) return { allowed: false, status: 403 };
  const method = REQUIRED_METHOD[kind];
  if (method !== undefined && request.method !== method) return { allowed: false, status: 405 };

  // "clientIp" in opts, not `opts.clientIp ?? ...`: an adapter that resolved no IP under its own
  // platform's trust rule (e.g. the Worker adapter finding no cf-connecting-ip header) sets this
  // key explicitly to `undefined` -- that must NOT fall through to the generic clientIp(headers)
  // heuristic, which would then trust a header (like x-real-ip) that adapter deliberately does
  // not. Only a caller who never mentioned clientIp at all (the key is absent) gets the fallback.
  const ip = "clientIp" in opts ? opts.clientIp : clientIp(request.headers);
  const limited =
    kind === "v" || kind === "r"
      ? isRateLimited(ip ?? "unknown", opts.replayRatePerMinute ?? DEFAULT_REPLAY_RATE_PER_MINUTE, replayRateLimiter)
      : isRateLimited(ip ?? "unknown", opts.ratePerMinute ?? DEFAULT_RATE_PER_MINUTE);
  if (limited) return { allowed: false, status: 204 };

  return { allowed: true, ip };
}

/**
 * Forwards an already-guard-checked, already-size-checked body in the background: kicks off the
 * forward and returns immediately, never awaiting it to completion and never throwing. A
 * disabled app (`AMIRACLE_ENABLED=false`) forwards nothing, same as every other entry point in
 * this package going inert without configuration.
 */
export function forwardTunnelBody(body: Uint8Array, kind: TunnelKind, request: Request, ip: string | undefined, opts: TunnelOptions = {}): void {
  let settings: Settings;
  try {
    settings = opts.settings ?? resolveSettingsFromEnv();
  } catch {
    return;
  }
  if (!settings.enabled) return;
  if (kind === "c" || kind === "v") return; // answered by tunnelReply, never forwarded in the background

  const fetchImpl = opts.fetchImpl ?? fetch;
  const forwardPromise = forwardToDestination(kind, body, request, settings, ip, fetchImpl).catch(() => undefined);
  if (opts.waitUntil) opts.waitUntil(forwardPromise);
  else void forwardPromise;
}

/** Kinds whose answer carries a body, so the adapter must send what tunnelReply returns. */
export function isReplyKind(kind: string): kind is "c" | "v" {
  return kind === "c" || kind === "v";
}

/**
 * The answer for the two kinds that have one: `c` (the gate's settings, cached in memory for 5
 * minutes, browsers may cache them as long) and `v` (the Umami visit token, `{"cache": ...}`,
 * or 204 -- waits for Umami at most 2 seconds). Call after the guards (and, for `v`, after the
 * body was read). Never throws.
 */
export async function tunnelReply(
  kind: "c" | "v",
  request: Request,
  body: Uint8Array | undefined,
  ip: string | undefined,
  opts: TunnelOptions = {},
): Promise<Response> {
  try {
    const settings = opts.settings ?? resolveSettingsFromEnv();
    const fetchImpl = opts.fetchImpl ?? fetch;

    if (kind === "c") {
      const config = await getReplayConfig(settings, fetchImpl);
      return new Response(config.json, {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": `private, max-age=${config.maxAgeSeconds}` },
      });
    }

    if (!settings.enabled) return noContent(204);
    const cache = await requestVisitToken(body, request, settings, ip, fetchImpl, opts.visitTimeoutMs ?? VISIT_TIMEOUT_MS);
    if (cache === undefined) return noContent(204);
    return new Response(JSON.stringify({ cache }), {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  } catch {
    return noContent(204);
  }
}

/**
 * Handles one tunnel request. Always resolves to a `Response` -- `204` on every path that may
 * have forwarded something (even nothing was actually sent, e.g. no credential, disabled,
 * oversized body, rate-limited, a dead backend), `403` when the same-origin guard rejects it,
 * `404` for a kind this tunnel does not know. Never throws: a bug in here must not become a
 * page-breaking error for every visitor hitting this route.
 */
export async function handleTunnel(request: Request, kind: string, opts: TunnelOptions = {}): Promise<Response> {
  try {
    const guard = checkTunnelGuards(request, kind, opts);
    if (!guard.allowed) return noContent(guard.status);

    if (kind === "c") return await tunnelReply("c", request, undefined, guard.ip, opts);

    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    const body = await readBodyCapped(request, maxBytes);
    if (body === undefined) return noContent(204);
    if (kind === "v") return await tunnelReply("v", request, body, guard.ip, opts);

    forwardTunnelBody(body, kind as TunnelKind, request, guard.ip, opts);
    return noContent(204);
  } catch {
    return noContent(204);
  }
}
