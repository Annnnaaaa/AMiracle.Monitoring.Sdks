// Where each tunnel kind actually goes, and with which credentials. Fixed destinations only
// (spec §3, global constraints "Tunnel limits"): every URL and credential below comes from this
// app's own `Settings`, never from the request. No Buffer/Node API here -- this module also runs
// inside Cloudflare Workers (worker.ts), so byte handling uses only Uint8Array/TextEncoder.

import { context } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import type { Settings } from "../core/settings.js";
import type { TunnelKind } from "./index.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type FetchLike = typeof fetch;

/** Forwards one already-size-checked request body to the destination its kind maps to. A
 *  missing credential (no ingest key, no DSN, no website ID) is a silent no-op, same as the
 *  rest of this package going inert without configuration -- never an error back to the tunnel. */
export async function forwardToDestination(
  kind: TunnelKind,
  body: Uint8Array,
  request: Request,
  settings: Settings,
  ip: string | undefined,
  fetchImpl: FetchLike,
): Promise<void> {
  switch (kind) {
    case "t":
      return forwardOtlp(body, request, settings, "traces", fetchImpl);
    case "l":
      return forwardOtlp(body, request, settings, "logs", fetchImpl);
    case "e":
      return forwardSentryEnvelope(body, settings, fetchImpl);
    case "a":
      return forwardUmami(body, request, settings, ip, fetchImpl);
    case "r":
      return forwardRecord(body, request, settings, ip, fetchImpl);
    case "c":
    case "v":
      // Answered with a body of their own (index.ts tunnelReply), never forwarded in the background.
      return;
  }
}

/** Largest decompressed `/_m/r` body: Umami's own per-request cap on /api/record (1,000,000 bytes). */
export const MAX_RECORD_BYTES = 1_000_000;
/** Umami's cap on events per /api/record request. */
export const MAX_RECORD_EVENTS = 200;
/** `/_m/v` waits for Umami at most this long (global constraints: the one kind that waits). */
export const VISIT_TIMEOUT_MS = 2000;

/** Like fetchWithTimeout, but returns the status and body text; the timeout covers reading the body too. */
export async function fetchBounded(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ status: number; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await context.with(suppressTracing(context.active()), async () => {
      const response = await fetchImpl(url, { ...init, signal: controller.signal });
      return { status: response.status, text: await response.text() };
    });
  } finally {
    clearTimeout(timer);
  }
}

function baseOf(url: URL): string {
  return url.toString().replace(/\/+$/, "");
}

/**
 * The visitor's address and user agent as Umami reads them on /api/record. /api/send takes them
 * inside the payload (forwardUmami), but /api/record calls `getClientInfo(request, {})` with an
 * EMPTY payload, so headers are the only channel. Umami v3.4.0 (src/lib/ip.ts) takes the first
 * present of: true-client-ip, cf-connecting-ip, fastly-client-ip, x-nf-client-connection-ip,
 * do-connecting-ip, x-real-ip, x-appengine-user-ip, x-forwarded-for, ... We send `x-real-ip` and
 * `x-forwarded-for` with the same value: x-real-ip wins in Umami's order and survives a Caddy in
 * front of Umami, which replaces an untrusted client's x-forwarded-for with the peer address (the
 * tunnel server's own). A CDN that sets cf-connecting-ip in front of Umami would still outrank both.
 */
function visitorHeaders(ip: string | undefined, request: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  if (ip !== undefined) {
    headers["x-real-ip"] = ip;
    headers["x-forwarded-for"] = ip;
  }
  const userAgent = request.headers.get("user-agent");
  if (userAgent !== null) headers["user-agent"] = userAgent;
  return headers;
}

const VISIT_FIELDS = ["hostname", "url", "referrer", "language", "screen"] as const;

/**
 * `/_m/v`: asks Umami for the visit token via an `identify` with no `id` and no `data` (which
 * writes no event). Resolves to the token, or undefined on any failure or timeout. Nothing else
 * from Umami's answer (sessionId, visitId) is ever returned.
 */
export async function requestVisitToken(
  body: Uint8Array | undefined,
  request: Request,
  settings: Settings,
  ip: string | undefined,
  fetchImpl: FetchLike,
  timeoutMs: number = VISIT_TIMEOUT_MS,
): Promise<string | undefined> {
  if (!settings.umamiUrl || !settings.umamiWebsiteId) return undefined;

  let given: Record<string, unknown> = {};
  if (body && body.byteLength > 0) {
    try {
      const parsed: unknown = JSON.parse(textDecoder.decode(body));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) given = parsed as Record<string, unknown>;
    } catch {
      // an unreadable body just means the defaults below
    }
  }

  // Only a few plain string fields of the visitor's own are taken; ip/userAgent are the server's view.
  const payload: Record<string, unknown> = {};
  for (const field of VISIT_FIELDS) {
    const value = given[field];
    if (typeof value === "string" && value.length <= 2048) payload[field] = value;
  }
  payload["hostname"] ??= new URL(request.url).hostname;
  payload["url"] ??= "/";
  payload["website"] = settings.umamiWebsiteId;
  if (ip !== undefined) payload["ip"] = ip;
  const userAgent = request.headers.get("user-agent");
  if (userAgent !== null) payload["userAgent"] = userAgent;

  try {
    const result = await fetchBounded(
      fetchImpl,
      `${baseOf(settings.umamiUrl)}/api/send`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "identify", payload }) },
      timeoutMs,
    );
    if (result.status !== 200) return undefined;
    const cache = (JSON.parse(result.text) as { cache?: unknown }).cache;
    return typeof cache === "string" && cache.length > 0 ? cache : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Inflates `body` (gzip), giving up -- undefined -- the moment the output passes `maxBytes`, or
 * at once for data that is not valid gzip. The output is counted as it streams, so a gzip bomb
 * is never inflated in full.
 */
export async function gunzipCapped(body: Uint8Array, maxBytes: number): Promise<Uint8Array | undefined> {
  try {
    const source = new ReadableStream<BufferSource>({
      start(controller) {
        controller.enqueue(body as Uint8Array<ArrayBuffer>);
        controller.close();
      },
    });
    // Looked up on globalThis, not named directly: Next's edge-runtime scan flags a bare
    // `DecompressionStream` as a Node-only API (it is not; Workers, Vercel Edge and Node 18+ all have it)
    // and fails a build whose instrumentation bundle mentions it.
    const Inflate = (globalThis as { DecompressionStream?: new (format: "gzip") => ReadableWritablePair<Uint8Array, BufferSource> }).DecompressionStream;
    if (!Inflate) return undefined;
    const reader = source.pipeThrough(new Inflate("gzip")).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch {
    return undefined;
  }
}

const VISIT_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{1,4096}$/;

/**
 * `/_m/r`: one gzip piece of a replay or heatmap. Checked, re-built with this app's own website
 * id (never the body's), and forwarded to Umami's /api/record with the visit token.
 */
async function forwardRecord(body: Uint8Array, request: Request, settings: Settings, ip: string | undefined, fetchImpl: FetchLike): Promise<void> {
  if (!settings.umamiUrl || !settings.umamiWebsiteId) return;
  if (request.headers.get("content-encoding")?.trim().toLowerCase() !== "gzip") return;
  const token = request.headers.get("x-amiracle-visit")?.trim();
  if (!token || !VISIT_TOKEN_PATTERN.test(token)) return;

  const raw = await gunzipCapped(body, MAX_RECORD_BYTES);
  if (!raw) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(raw));
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null) return;
  const { type, payload } = parsed as { type?: unknown; payload?: unknown };
  if (type !== "record" && type !== "heatmap") return;
  if (typeof payload !== "object" || payload === null) return;
  const { events, timestamp } = payload as { events?: unknown; timestamp?: unknown };
  if (!Array.isArray(events) || events.length > MAX_RECORD_EVENTS) return;
  if (timestamp !== undefined && !(typeof timestamp === "number" && Number.isFinite(timestamp))) return;

  const outgoing: Record<string, unknown> = { website: settings.umamiWebsiteId, events };
  if (timestamp !== undefined) outgoing["timestamp"] = timestamp;

  await fetchWithTimeout(
    fetchImpl,
    `${baseOf(settings.umamiUrl)}/api/record`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-umami-cache": token, ...visitorHeaders(ip, request) },
      body: JSON.stringify({ type, payload: outgoing }),
    },
    settings.exportTimeoutMs,
  );
}

/** Sends with tracing suppressed, as the OTLP exporters do: forwarding is monitoring traffic, and
 *  under the Node SDK each browser batch would otherwise add spans of its own to the app's traces. */
async function fetchWithTimeout(fetchImpl: FetchLike, url: string, init: RequestInit, timeoutMs: number): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await context.with(suppressTracing(context.active()), () => fetchImpl(url, { ...init, signal: controller.signal }));
  } finally {
    clearTimeout(timer);
  }
}

async function forwardOtlp(
  body: Uint8Array,
  request: Request,
  settings: Settings,
  signal: "traces" | "logs",
  fetchImpl: FetchLike,
): Promise<void> {
  if (!settings.ingestEndpoint || !settings.ingestKey) return;
  const base = settings.ingestEndpoint.toString().replace(/\/+$/, "");
  await fetchWithTimeout(
    fetchImpl,
    `${base}/v1/${signal}`,
    {
      method: "POST",
      headers: {
        "content-type": request.headers.get("content-type") ?? "application/x-protobuf",
        authorization: `Bearer ${settings.ingestKey}`,
      },
      body: body as BodyInit,
    },
    settings.exportTimeoutMs,
  );
}

/** `https://<key>@<host>/<projectId>` -> GlitchTip's envelope ingest URL and the key to auth with. */
export function glitchtipEnvelopeUrl(dsn: string): { url: string; key: string } {
  const parsed = new URL(dsn);
  const projectId = parsed.pathname.replace(/^\/+|\/+$/g, "");
  return { url: `${parsed.protocol}//${parsed.host}/api/${projectId}/envelope/`, key: parsed.username };
}

/** Rewrites the envelope header's own `dsn` field (which a visitor's SDK fills in and which this
 *  tunnel must never trust for routing) to this app's DSN, leaving every item untouched.
 *  Returns undefined when the header line is not valid JSON -- a malformed envelope is dropped,
 *  not forwarded half-rewritten. */
export function rewriteEnvelopeDsn(body: Uint8Array, dsn: string): Uint8Array | undefined {
  const newline = body.indexOf(0x0a);
  const headerBytes = newline === -1 ? body : body.subarray(0, newline);
  const rest = newline === -1 ? new Uint8Array(0) : body.subarray(newline); // keeps the leading \n

  let header: Record<string, unknown>;
  try {
    header = JSON.parse(textDecoder.decode(headerBytes)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  header["dsn"] = dsn;

  const newHeaderBytes = textEncoder.encode(JSON.stringify(header));
  const out = new Uint8Array(newHeaderBytes.byteLength + rest.byteLength);
  out.set(newHeaderBytes, 0);
  out.set(rest, newHeaderBytes.byteLength);
  return out;
}

async function forwardSentryEnvelope(body: Uint8Array, settings: Settings, fetchImpl: FetchLike): Promise<void> {
  if (!settings.sentryDsn) return;
  const rewritten = rewriteEnvelopeDsn(body, settings.sentryDsn);
  if (!rewritten) return;

  const { url, key } = glitchtipEnvelopeUrl(settings.sentryDsn);
  await fetchWithTimeout(
    fetchImpl,
    url,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-sentry-envelope",
        "x-sentry-auth": `Sentry sentry_version=7, sentry_client=amiracle-monitoring-tunnel/0.1.0, sentry_key=${key}`,
      },
      body: rewritten as BodyInit,
    },
    settings.exportTimeoutMs,
  );
}

async function forwardUmami(body: Uint8Array, request: Request, settings: Settings, ip: string | undefined, fetchImpl: FetchLike): Promise<void> {
  if (!settings.umamiUrl || !settings.umamiWebsiteId) return;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(textDecoder.decode(body)) as Record<string, unknown>;
  } catch {
    return;
  }

  const existingPayload = parsed["payload"];
  const payload: Record<string, unknown> = typeof existingPayload === "object" && existingPayload !== null ? { ...existingPayload } : {};

  // Only the server's own view of the visitor goes in, never whatever a visitor's own body
  // claimed (the same "spoofed client IP" boundary as clientIp itself, ip.ts). The visitor-
  // supplied values are deleted outright first -- not just overwritten when the server has a
  // value -- so a body with no server-resolved IP (or no User-Agent header) cannot fall back to
  // whatever the visitor's own script claimed for ip/userAgent/browser/os/device.
  delete payload["ip"];
  delete payload["userAgent"];
  delete payload["browser"];
  delete payload["os"];
  delete payload["device"];

  payload["website"] = settings.umamiWebsiteId;
  if (ip !== undefined) payload["ip"] = ip;
  const userAgent = request.headers.get("user-agent");
  if (userAgent !== null) payload["userAgent"] = userAgent;
  parsed["payload"] = payload;

  const base = settings.umamiUrl.toString().replace(/\/+$/, "");
  await fetchWithTimeout(
    fetchImpl,
    `${base}/api/send`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(parsed),
    },
    settings.exportTimeoutMs,
  );
}
