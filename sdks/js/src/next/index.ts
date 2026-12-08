// `@annnnaaaa/monitoring/next`: `register()` for Next.js's `instrumentation.ts`, and
// `withAMiracle` (config.ts) for source-map upload at build time. Next.js calls `register()`
// once per runtime the app actually uses (Node and/or edge), at server start -- before any route
// module loads, which is exactly the ordering the Node entry's plain-ESM http/pino/winston
// instrumentation needs (brief's known limitation: `node --import .../node/register` gets this
// for a plain Node server; Next's own `instrumentation.ts` contract gives it for free here).
//
// `process.env.NEXT_RUNTIME` is Next's own signal for which runtime is loading this module:
// `"nodejs"` or `"edge"` (unset outside Next.js, or in the browser bundle, which never imports
// this file). Each branch imports its matching entry point dynamically and only that one -- not
// as an optimization, but so the Node SDK's own imports (node:fs, pino/winston instrumentation
// hooks, etc.) are never pulled into the module graph Next.js bundles for the edge runtime, and
// vice versa for `node:async_hooks`-only edge code reaching a plain Node bundler that does not
// expect it.

export type { Settings } from "../core/settings.js";
export { withAMiracle } from "./config.js";

/**
 * Next.js's `onRequestError` (instrumentation.ts, Next 15+): errors in route handlers, server
 * components, server actions and middleware, which Next.js catches itself. Export it next to
 * `register`: `export { register, onRequestError } from "@annnnaaaa/monitoring/next";`
 */
export async function onRequestError(
  error: unknown,
  request: { path: string; method: string; headers: Record<string, string | string[] | undefined> },
  context: { routerKind?: string; routePath?: string; routeType?: string },
): Promise<void> {
  try {
    if (process.env["NEXT_RUNTIME"] === "nodejs") {
      const { captureRequestError } = await import("../node/index.js");
      await captureRequestError(error, request, context);
    } else if (process.env["NEXT_RUNTIME"] === "edge") {
      const { captureEdgeRequestError } = await import("../edge/index.js");
      await captureEdgeRequestError(error, request, context, process.env as Record<string, string | undefined>);
    }
  } catch {
    // Telemetry never throws into the app.
  }
}

export async function register(): Promise<void> {
  if (process.env["NEXT_RUNTIME"] === "edge") {
    const { startEdgeMonitoring } = await import("../edge/index.js");
    startEdgeMonitoring(process.env as Record<string, string | undefined>);
    return;
  }

  if (process.env["NEXT_RUNTIME"] === "nodejs") {
    const { startMonitoring } = await import("../node/index.js");
    startMonitoring();
    return;
  }

  // Neither value: not running under Next.js (or a future runtime this package does not yet
  // know). Nothing to start -- never guess, never throw (global constraints: inert without
  // configuration, telemetry never harms an app).
}
