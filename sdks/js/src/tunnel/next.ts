// Next.js App Router adapter: a route at `app/_m/[kind]/route.ts` re-exporting `GET` and `POST` from here,
// or `export const { GET, POST } = createTunnelRoute(opts)` for an app that needs to pass options
// (settings, a non-default rate, etc -- a bare `export { POST }` has no way to supply any).
// Next.js 16 made route params a Promise (`await params`); Next.js 15 and earlier passed them
// directly. At RUNTIME both shapes still work here (`await` on a plain object just resolves
// immediately) -- but the PUBLIC type (`NextTunnelRouteContext`, what `POST`/`createTunnelRoute`
// declare) only admits the Promise shape, narrower than that: Next.js 16's own generated route
// type-checking (`.next/types/.../route.ts`, under a webpack build -- Task 6 review) requires an
// exported route handler's second parameter to satisfy `ParamCheck<RouteContext>`, which demands
// `params` be assignable to *exactly* `Promise<any>` -- a union with a non-Promise member fails
// that check outright, which broke a bare `export { POST } from ".../next/tunnel"` under
// `--webpack`. `InternalRouteContext` (handleRoute's own parameter type) keeps the wider union,
// so the runtime-tolerance test below (giving a plain object, not a Promise) still compiles and
// still proves this adapter works against a pre-Next.js-16 host that never wraps `params` at all.
// `NextRequest` is imported as a type only -- it is a `Request` subtype, so this also works
// unmodified when Next.js calls it with a plain `Request` in a test. `next` itself stays a
// devDependency (types only); see package.json.
//
// `bareRouteHandler`'s detached forward (index.ts's "no waitUntil -> void forwardPromise") is not
// enough on its own in a serverless/edge host: once the response is sent, the platform is free to
// freeze or recycle the function before a detached promise resolves, dropping the forward
// entirely. Next.js 15+'s `after()` (from `next/server`) is built exactly for this -- it keeps
// the request alive for whatever is handed to it -- so this adapter uses it automatically when
// present, falling back to the same detached execution on an older Next.js.

import type { NextRequest } from "next/server";
import { clientIp } from "./ip.js";
import { handleTunnel, type TunnelOptions } from "./index.js";

/** The public type: exactly what Next.js 16's generated route checker requires, and what
 *  `POST`/`createTunnelRoute` declare. See this file's header comment. */
export interface NextTunnelRouteContext {
  params: Promise<{ kind: string }>;
}

/** `handleRoute`'s own, wider parameter type -- not exported: a Next.js 15-style synchronous
 *  `params` is still accepted at runtime (`await` on a plain object resolves immediately), even
 *  though the public type above no longer admits it directly. */
interface InternalRouteContext {
  params: Promise<{ kind: string }> | { kind: string };
}

type AfterFn = (callback: () => unknown) => void;

/** `next/server.js`, not the extensionless `"next/server"`: Next's own package has no `exports`
 *  map, so plain ESM module resolution (this package's own build, and Node running it outside a
 *  bundler) needs the real file name; Next's bundler resolves either form the same way. */
async function resolveAfter(): Promise<AfterFn | undefined> {
  try {
    const mod = (await import("next/server.js")) as { after?: AfterFn };
    return typeof mod.after === "function" ? mod.after : undefined;
  } catch {
    return undefined;
  }
}

/** Trusts `x-real-ip` (which Vercel's own edge network overwrites) then the generic
 *  `clientIp(headers)` order -- see that function's doc comment for the platforms each header in
 *  that order is actually sound on. */
function nextClientIp(request: Request): string | undefined {
  return clientIp(request.headers);
}

async function handleRoute(request: NextRequest | Request, context: InternalRouteContext, opts: TunnelOptions): Promise<Response> {
  const params = await context.params;
  const ip = "clientIp" in opts ? opts.clientIp : nextClientIp(request);
  const effectiveOpts: TunnelOptions = { ...opts, clientIp: ip };

  if (!effectiveOpts.waitUntil) {
    const after = await resolveAfter();
    if (after) {
      effectiveOpts.waitUntil = (forwardPromise) => {
        try {
          after(() => forwardPromise);
        } catch {
          // after() throws when called outside an active request scope (e.g. this ran outside
          // Next.js's own request handling, such as a test that does not mock next/server) --
          // fall back to the same detached execution handleTunnel already uses with no waitUntil.
          void forwardPromise;
        }
      };
    }
  }

  return handleTunnel(request, params.kind, effectiveOpts);
}

/** A route handler bound to `opts`, for an app that needs to pass settings, a non-default rate,
 *  etc -- `export const { POST } = createTunnelRoute({ settings })`. */
export function createTunnelRoute(opts: TunnelOptions = {}): {
  GET: (request: NextRequest | Request, context: NextTunnelRouteContext) => Promise<Response>;
  POST: (request: NextRequest | Request, context: NextTunnelRouteContext) => Promise<Response>;
} {
  return {
    GET: (request, context) => handleRoute(request, context, opts),
    POST: (request, context) => handleRoute(request, context, opts),
  };
}

/** `GET /_m/c` (the replay settings); every other kind is a POST. */
export async function GET(request: NextRequest | Request, context: NextTunnelRouteContext, opts: TunnelOptions = {}): Promise<Response> {
  return handleRoute(request, context, opts);
}

export async function POST(request: NextRequest | Request, context: NextTunnelRouteContext, opts: TunnelOptions = {}): Promise<Response> {
  return handleRoute(request, context, opts);
}
