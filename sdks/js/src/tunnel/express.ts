// Express adapter. No `express` import at all, not even for types: the parameter types below
// are a minimal structural subset of Express's real `Request`/`Response` (and of plain Node's
// `http.IncomingMessage`/`ServerResponse`, which already satisfy them), so a consumer's own
// `RequestHandler` type is assignable from `amiracleTunnel()`'s return value by structural
// typing alone -- nothing here needs `express` or `@types/express` installed, as a peer or
// otherwise, to compile or run.
//
// Three things this version fixes relative to a naive "read the body, then call handleTunnel":
// 1. An oversized body used to be handled by destroying the socket (`req.destroy()`) the moment
//    it was detected, which resets the connection before the `204` this code already decided on
//    ever reaches the client.
// 2. ...then fixed by draining the rest of the stream before responding -- which keeps the
//    socket alive for the response, but is unbounded in TIME: a client trickling bytes past the
//    cap (or never finishing at all) holds the connection, and this handler's only response slot,
//    open indefinitely. `readCapped` below instead responds the moment it knows the answer is
//    `204` -- an oversized `Content-Length` up front, a mid-stream overflow, or an overall read
//    deadline -- and only then closes the connection (`Connection: close`, `req.destroy()` after
//    the response has flushed), so the client gets its `204` immediately and the server holds
//    nothing waiting on a slow or stalled body.
// 3. The cheap guards (kind, same-origin, rate limit) run on a headers-only `Request` BEFORE the
//    body is read at all -- `checkTunnelGuards` is a pure header/origin/rate-limit check with no
//    body dependency, so a request these reject never pays for reading or buffering its body,
//    and (being called exactly once here) is never also re-run inside `handleTunnel`.

import { checkTunnelGuards, DEFAULT_MAX_BYTES, forwardTunnelBody, tunnelReply, type TunnelKind, type TunnelOptions } from "./index.js";

export interface ExpressLikeRequest {
  method?: string;
  url?: string;
  originalUrl?: string;
  headers: Record<string, string | string[] | undefined>;
  params: Record<string, string | undefined>;
  /** Express's own resolved IP, honouring the app's `trust proxy` setting. */
  ip?: string;
  socket?: { remoteAddress?: string };
  resume(): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
  destroy(error?: Error): unknown;
}

export interface ExpressLikeResponse {
  status(code: number): this;
  end(chunk?: string): void;
  setHeader(name: string, value: string): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

export type ExpressLikeHandler = (req: ExpressLikeRequest, res: ExpressLikeResponse, next: (err?: unknown) => void) => void;

export type ExpressTunnelOptions = TunnelOptions & {
  /**
   * How long to wait for the whole (within-`maxBytes`) body before giving up and answering `204`,
   * the same as an oversized one. Without this, a client that trickles bytes slowly enough to
   * never cross `maxBytes`, but also never finishes, would hold the connection -- and this
   * handler's only response -- open forever. Default 10 seconds.
   */
  readDeadlineMs?: number;
};

const DEFAULT_READ_DEADLINE_MS = 10_000;

/** Express's own `req.ip` (which respects `app.set("trust proxy", ...)`) first; the raw TCP peer
 *  address otherwise. Deliberately does not look at any `x-forwarded-for`/`x-real-ip` header
 *  itself -- when `trust proxy` is off, `req.ip` already **is** the socket address, so reading a
 *  visitor-writable header here would just let them pick their own rate-limit bucket. */
export function resolveExpressIp(req: ExpressLikeRequest): string | undefined {
  const ip = req.ip?.trim();
  if (ip) return ip;
  const remote = req.socket?.remoteAddress?.trim();
  return remote && remote.length > 0 ? remote : undefined;
}

function toHeaders(req: ExpressLikeRequest): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  return headers;
}

function requestUrl(req: ExpressLikeRequest): URL {
  const host = req.headers["host"];
  const hostValue = typeof host === "string" ? host : Array.isArray(host) ? host[0] : undefined;
  return new URL(req.originalUrl || req.url || "/", `http://${hostValue ?? "localhost"}`);
}

function declaredContentLength(req: ExpressLikeRequest): number | undefined {
  const value = req.headers["content-length"];
  const raw = typeof value === "string" ? value : Array.isArray(value) ? value[0] : undefined;
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * A client whose upload is still in flight when the socket is torn down can see that as a TCP
 * reset rather than a clean close (destroying a socket with unread bytes still sitting in its
 * receive buffer is exactly what triggers this at the OS level) -- which, depending on the
 * client, can mean it never gets to read the response this code already sent. So the request
 * stream is drained (`resume()`, discarding whatever arrives) for up to this long before this
 * code gives up and destroys the connection regardless; a body that was already fully in the
 * kernel's receive buffer (the common "oversized Content-Length" case) drains in well under this.
 * This only delays when the SOCKET closes, never the response itself, which `respondAndClose`
 * sends immediately either way.
 */
const DRAIN_GRACE_MS = 1_000;

/**
 * Sends `status` immediately and then closes the connection instead of leaving it keep-alive:
 * used only for the "we are not reading (the rest of) this body" responses below, where the
 * client may still be sending bytes this code never consumes. `Connection: close` tells the
 * client not to reuse this socket; the connection is then actually torn down once BOTH the
 * response has flushed (`res.on("finish", ...)`) AND the request has either drained naturally or
 * `DRAIN_GRACE_MS` has elapsed -- destroying it any earlier is what risks the reset described
 * above.
 */
function respondAndClose(req: ExpressLikeRequest, res: ExpressLikeResponse, status: number): void {
  try {
    res.setHeader("connection", "close");
  } catch {
    // best effort -- some response doubles in tests may not implement setHeader
  }

  let responseDone = false;
  let requestDone = false;
  let destroyed = false;

  const maybeDestroy = (): void => {
    if (destroyed || !responseDone || !requestDone) return;
    destroyed = true;
    clearTimeout(graceTimer);
    try {
      req.destroy();
    } catch {
      // already gone
    }
  };

  try {
    req.on("end", () => {
      requestDone = true;
      maybeDestroy();
    });
    req.on("error", () => {
      requestDone = true;
      maybeDestroy();
    });
    req.resume(); // discard whatever is left instead of leaving it buffered
  } catch {
    requestDone = true; // no stream API on this double -- nothing to drain
  }

  const graceTimer = setTimeout(() => {
    requestDone = true; // give up waiting for a natural drain; close regardless
    maybeDestroy();
  }, DRAIN_GRACE_MS);
  (graceTimer as unknown as { unref?: () => void }).unref?.();

  try {
    res.on("finish", () => {
      responseDone = true;
      maybeDestroy();
    });
  } catch {
    responseDone = true; // no "finish" event available on this double
  }

  res.status(status).end();
  maybeDestroy(); // in case both were already settled synchronously
}

interface ReadCappedResult {
  /** Present only when the whole body arrived within `maxBytes` and `deadlineMs`. */
  body?: Buffer;
  /**
   * True once this function has already sent the response itself (an oversized `Content-Length`,
   * a mid-stream overflow, or the read deadline) -- the caller must not respond again.
   */
  responded: boolean;
}

/**
 * Reads at most `maxBytes` of `req`, bounded in TIME as well as memory:
 * - a `Content-Length` that already declares more than the cap is rejected before a single byte
 *   is read;
 * - a mid-stream overflow answers `204` the moment it is detected -- not after draining the rest
 *   of the body, which is what let a slow client hold the connection (and this handler's only
 *   response) open indefinitely;
 * - `deadlineMs` catches a client that never crosses the cap but also never finishes, the same
 *   way.
 * Every "stopped early" path uses `respondAndClose` and reports `responded: true`.
 */
async function readCapped(req: ExpressLikeRequest, res: ExpressLikeResponse, maxBytes: number, deadlineMs: number): Promise<ReadCappedResult> {
  const declared = declaredContentLength(req);
  if (declared !== undefined && declared > maxBytes) {
    respondAndClose(req, res, 204);
    return { responded: true };
  }

  return new Promise<ReadCappedResult>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const timer = setTimeout(() => {
      respondAndClose(req, res, 204);
      finish({ responded: true });
    }, deadlineMs);
    (timer as unknown as { unref?: () => void }).unref?.();

    function finish(result: ReadCappedResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    }

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        respondAndClose(req, res, 204);
        finish({ responded: true });
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      finish({ body: Buffer.concat(chunks), responded: false });
    });

    req.on("error", () => {
      // The stream itself failed; there is nothing left to forward and (per the global
      // constraint that telemetry never throws into the app) nothing to report either --
      // the connection is going away on its own, so there is no response left to close out.
      finish({ responded: true });
    });
  });
}

/** Writes the answer `tunnelReply` produced (kinds c and v). */
async function sendReply(res: ExpressLikeResponse, reply: Response): Promise<void> {
  const text = await reply.text();
  res.status(reply.status);
  reply.headers.forEach((value, name) => res.setHeader(name, value));
  if (text.length > 0) res.end(text);
  else res.end();
}

export function amiracleTunnel(opts: ExpressTunnelOptions = {}): ExpressLikeHandler {
  return (req, res, _next): void => {
    void (async (): Promise<void> => {
      const kind = typeof req.params["kind"] === "string" ? req.params["kind"] : "";
      const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
      const deadlineMs = opts.readDeadlineMs ?? DEFAULT_READ_DEADLINE_MS;
      // Honours an explicit opts.clientIp override (e.g. in a test); otherwise this adapter's
      // own resolution (req.ip / req.socket.remoteAddress) decides.
      const ip = "clientIp" in opts ? opts.clientIp : resolveExpressIp(req);
      const effectiveOpts: TunnelOptions = { ...opts, clientIp: ip };

      try {
        const url = requestUrl(req);
        const headers = toHeaders(req);

        // Cheap guards first, on a headers-only Request -- no body read yet.
        const headersOnlyRequest = new Request(url, { method: req.method ?? "POST", headers });
        const guard = checkTunnelGuards(headersOnlyRequest, kind, effectiveOpts);
        if (!guard.allowed) {
          req.resume(); // drain whatever body was sent so the socket stays reusable
          res.status(guard.status).end();
          return;
        }

        if (kind === "c") {
          // A GET: no body to read.
          req.resume();
          await sendReply(res, await tunnelReply("c", headersOnlyRequest, undefined, guard.ip, effectiveOpts));
          return;
        }

        const result = await readCapped(req, res, maxBytes, deadlineMs);
        if (result.responded || result.body === undefined) return; // readCapped already answered

        const webRequest = new Request(url, {
          method: req.method ?? "POST",
          headers,
          body: result.body.length > 0 ? (result.body as BodyInit) : undefined,
        });
        if (kind === "v") {
          await sendReply(res, await tunnelReply("v", webRequest, result.body, guard.ip, effectiveOpts));
          return;
        }
        forwardTunnelBody(result.body, kind as TunnelKind, webRequest, guard.ip, effectiveOpts);
        res.status(204).end();
      } catch {
        // Never throw into the host app (global constraints): answer 204 and move on.
        res.status(204).end();
      }
    })();
  };
}
