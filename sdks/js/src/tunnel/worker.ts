// Cloudflare Workers adapter. `env` carries the same settings names as everywhere else in this
// package (AMIRACLE_*, SENTRY_DSN, ...) as plain string bindings; `ctx.waitUntil` keeps the
// forward running after the `204` response is sent, which `respondWith`/the Workers runtime
// otherwise has no reason to wait for. No `@cloudflare/workers-types` dependency: the one method
// this file needs is typed directly below instead of pulling in the whole ambient type package.

import { resolveSettings } from "../core/settings.js";
import { handleTunnel, type TunnelOptions } from "./index.js";

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export type WorkerTunnelOptions = Omit<TunnelOptions, "settings" | "waitUntil">;

/** The route path is expected to end in `/_m/<kind>` (e.g. `/_m/t`); the last path segment is
 *  taken as the kind, same as a Worker route like `/_m/*`. */
function kindFromPath(request: Request): string {
  const segments = new URL(request.url).pathname.split("/").filter((s) => s.length > 0);
  return segments[segments.length - 1] ?? "";
}

/** Cloudflare's own header -- the one proxy hop every Worker sits behind always sets this itself
 *  and nothing upstream of it can override, so it is trusted directly. Deliberately not the
 *  generic `clientIp(headers)` fallback: that also reads `x-real-ip`/`x-forwarded-for`, neither
 *  of which Cloudflare's edge guarantees the way it guarantees `cf-connecting-ip`. */
function cloudflareClientIp(request: Request): string | undefined {
  const value = request.headers.get("cf-connecting-ip")?.trim();
  return value && value.length > 0 ? value : undefined;
}

export async function handleWorkerTunnel(
  request: Request,
  env: Record<string, string | undefined>,
  ctx: WorkerExecutionContext,
  opts: WorkerTunnelOptions = {},
): Promise<Response> {
  const settings = resolveSettings(env);
  // "clientIp" in opts, not `??`: this adapter's decision to trust only cf-connecting-ip (even
  // when that header is absent, so the resolved IP is itself undefined) must not fall through to
  // checkTunnelGuards' own generic fallback, which also reads x-real-ip/x-forwarded-for -- see
  // index.ts's checkTunnelGuards for why the same distinction matters there.
  const ip = "clientIp" in opts ? opts.clientIp : cloudflareClientIp(request);
  return handleTunnel(request, kindFromPath(request), {
    ...opts,
    settings,
    clientIp: ip,
    waitUntil: (promise) => ctx.waitUntil(promise),
  });
}
