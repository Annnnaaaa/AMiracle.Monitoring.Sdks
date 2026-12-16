// The Node entry point: `import { startMonitoring } from "@a-miracle/monitoring/node"`. One
// function sends traces, metrics and logs to AMiracle.Monitoring and exceptions to GlitchTip.
// With no ingest key and no endpoint it exports nothing and says so in one log line. Telemetry
// never throws into the app: exporters run in the background, with bounded buffers and short
// timeouts. Port of AMiracleMonitoringExtensions.cs for Node.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as Sentry from "@sentry/node";
import { anonymizeUrl } from "../core/anonymize.js";
import { resourceAttributes } from "../core/identity.js";
import { TRACE_ID_TAG } from "../core/sentry-scrub.js";
import { parseTraceparent } from "../core/traceparent.js";
import { resolveSettings, type Settings } from "../core/settings.js";
import { setActiveFlush } from "./flush.js";
import { installEsmLoaderHook, startOtel, type OtelHandle } from "./otel.js";
import { startSentry, type SentryHandle } from "./sentry.js";

export type { Settings } from "../core/settings.js";
export { flushAfter } from "./flush.js";

export interface MonitoringHandle {
  settings: Settings;
  /** Forces queued telemetry out now; bounded, never throws. Used by flushAfter and serverless callers directly. */
  flush(timeoutMs?: number): Promise<void>;
  /** Flushes, then closes exporters and the Sentry client; bounded well under a container's stop grace period. */
  shutdown(): Promise<void>;
}

interface State {
  handle: MonitoringHandle;
  otel?: OtelHandle;
  sentry?: SentryHandle;
}

// Idempotent (brief, Review Focus 1): a shared "service defaults" helper and the app may both
// call startMonitoring. A second call would add a second exporter per signal and double every
// byte sent -- it instead returns the first call's handle, with a warning, the same as .NET's
// AddAMiracleMonitoring.
let current: State | undefined;

export function startMonitoring(overrides: Partial<Settings> = {}): MonitoringHandle {
  if (current) {
    current.handle.settings.warnings.push(
      "startMonitoring was called more than once; the settings of the later call were ignored. Configure it in one place.",
    );
    return current.handle;
  }

  const defaultApp = readNearestPackageName(process.cwd());
  const settings = resolveSettings(process.env as Record<string, string | undefined>, { ...overrides, defaultApp });

  // Before otel.ts/sentry.ts touch http/pino/winston: see installEsmLoaderHook's own comment.
  if (settings.enabled) installEsmLoaderHook();

  const otel = settings.enabled ? startOtel(settings, resourceAttributes(settings)) : undefined;
  const sentry = settings.enabled ? startSentry(settings, otel) : undefined;

  const handle: MonitoringHandle = {
    settings,
    async flush(timeoutMs = settings.exportTimeoutMs) {
      await Promise.allSettled([otel?.flush(timeoutMs), sentry?.flush(timeoutMs)]);
    },
    async shutdown() {
      await Promise.allSettled([otel?.shutdown(), sentry?.close(1000)]);
      setActiveFlush(undefined);
      current = undefined;
    },
  };

  current = { handle, otel, sentry };
  setActiveFlush(() => handle.flush());
  logStartupLine(settings);
  return handle;
}

/**
 * Reports an error the app handled itself, such as the one an Express error handler turns into
 * a 500 (it never reaches a process-level handler):
 *   app.use((err, req, res, next) => { captureError(err); res.status(500).end(); });
 * Carries the active span's trace. Does nothing without a started SDK and a DSN; never throws.
 */
export function captureError(error: unknown): void {
  if (!current?.sentry) return;
  try {
    Sentry.captureException(error);
  } catch {
    // Telemetry never throws into the app.
  }
}

/** What Next.js passes to instrumentation.ts's `onRequestError` (Next 15+), as far as it is used here. */
export interface RequestErrorRequest {
  path: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface RequestErrorContext {
  routerKind?: string;
  routePath?: string;
  routeType?: string;
}

/**
 * Reports an error Next.js caught in a route handler, server component, server action or
 * middleware (they never reach a process-level handler). Tagged with the route pattern, the
 * method and the anonymized path; the request's own headers are not attached. The trace is the
 * active span's when there is one, otherwise the incoming `traceparent`'s, so the error still
 * joins the browser's trace. Flushed before returning: on a serverless platform the function
 * may freeze right after. Does nothing without a started SDK and a DSN; never throws.
 */
export async function captureRequestError(error: unknown, request: RequestErrorRequest, context: RequestErrorContext): Promise<void> {
  const state = current;
  if (!state?.sentry) return;
  try {
    const header = request.headers["traceparent"];
    const incoming = parseTraceparent(Array.isArray(header) ? header[0] : header);
    Sentry.withScope((scope) => {
      scope.setTag("http.method", request.method);
      scope.setTag("url.path", anonymizeUrl(request.path, { allowQuery: [] }));
      if (context.routePath) scope.setTag("next.route", context.routePath);
      if (context.routeType) scope.setTag("next.route_type", context.routeType);
      // The caller's trace, so the error joins it. Not its span id: that is the caller's span,
      // not one of this server's. beforeSend sets both from the active span when there is one.
      if (incoming) scope.setTag(TRACE_ID_TAG, incoming.traceId);
      Sentry.captureException(error);
    });
    // Only where the function may freeze right after the response; a long-running server sends
    // in the background, and Next.js awaits this hook, so a flush would delay the error response.
    if (isServerless()) await state.sentry.flush(state.handle.settings.exportTimeoutMs);
  } catch {
    // Telemetry never throws into the app.
  }
}

/** Vercel, AWS Lambda and Netlify functions, which may freeze as soon as the response is sent. */
function isServerless(): boolean {
  return Boolean(process.env["VERCEL"] || process.env["AWS_LAMBDA_FUNCTION_NAME"] || process.env["NETLIFY"]);
}

/** `defaultApp`: the fallback used only when AMIRACLE_APP is absent (R1), read without the core
 *  doing any I/O of its own -- core/settings.ts must run in browsers and edge runtimes too. */
function readNearestPackageName(startDir: string): string | undefined {
  let dir = startDir;
  for (;;) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown };
        return typeof pkg.name === "string" && pkg.name.trim() !== "" ? pkg.name : undefined;
      } catch {
        return undefined;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** The single line that says what the package is doing; never the key. Port of StartupLine. */
function logStartupLine(s: Settings): void {
  for (const warning of s.warnings) console.warn(`AMiracle.Monitoring: ${warning}`);

  const errors = !s.enabled || !s.sentryDsn ? "not reported (no SENTRY_DSN)" : "reported to GlitchTip";
  if (!s.enabled) {
    console.log("AMiracle.Monitoring is disabled (AMIRACLE_ENABLED=false); telemetry is not exported");
  } else if (!s.ingestEndpoint) {
    const reason = !s.ingestKey ? "no AMIRACLE_INGEST_KEY or AMIRACLE_INGEST_ENDPOINT" : "AMIRACLE_INGEST_ENDPOINT is not set";
    console.log(`AMiracle.Monitoring: telemetry is not exported (${reason}); exceptions are ${errors}`);
  } else {
    const auth = s.ingestKey ? "with its ingest key" : "without a key (local endpoint)";
    console.log(
      `AMiracle.Monitoring: exporting ${s.app}/${s.env} release ${s.release} to ${s.ingestEndpoint.toString()} ${auth}, ` +
        `trace sampling ${s.traceSampleRatio}; exceptions are ${errors}`,
    );
  }
}
