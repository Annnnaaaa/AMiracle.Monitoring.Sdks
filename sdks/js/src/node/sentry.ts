// Exceptions go to GlitchTip through the official Sentry SDK, directly -- never through the
// Collector and its PII rules -- so everything that can carry personal data or secrets is
// scrubbed here, before it leaves the process. Port of
// sdks/dotnet/AMiracle.Monitoring.AspNetCore/Errors.cs for Node.

import { trace } from "@opentelemetry/api";
import { InstrumentationBase, InstrumentationNodeModuleDefinition, registerInstrumentations } from "@opentelemetry/instrumentation";
import * as Sentry from "@sentry/node";
import { maskTemplate, scrubText } from "../core/scrub.js";
import {
  SAFE_HEADERS,
  scrubRequest as scrubRequestCore,
  sharedSentryOptions,
  type RequestSnapshot,
} from "../core/sentry-scrub.js";
import type { Settings } from "../core/settings.js";
import type { OtelHandle } from "./otel.js";

export { TRACE_ID_TAG, SPAN_ID_TAG, SAFE_HEADERS } from "../core/sentry-scrub.js";

export interface SentryHandle {
  /** Sends queued events/breadcrumbs now; does not close the client. */
  flush(timeoutMs: number): Promise<boolean>;
  close(timeoutMs: number): Promise<boolean>;
}

/** Undefined when there is no DSN: exceptions are independent of the ingest key (.NET parity). */
export function startSentry(settings: Settings, otel: OtelHandle | undefined): SentryHandle | undefined {
  if (!settings.enabled || !settings.sentryDsn) return undefined;

  // Our own breadcrumb bridge (below), not Sentry's built-in pino/winston integrations: those
  // feed Sentry's separate structured-logs protocol via beforeSendLog, not breadcrumbs, and
  // never see the raw call arguments pino/winston already discarded by the time they run.
  registerInstrumentations({ instrumentations: [new LoggerBreadcrumbInstrumentation()] });

  Sentry.init({
    dsn: settings.sentryDsn,
    // `resolveTrace`/`resolveSnapshot` are called lazily by `sharedSentryOptions`'s `beforeSend`,
    // once per event -- "the active span right now" is only meaningful at capture time.
    ...sharedSentryOptions(settings, SAFE_HEADERS, resolveActiveTrace, () => resolveIncomingSnapshot(otel)),
    // Node-only extra: Sentry neither samples spans nor registers its own tracer provider, so
    // spans created through @opentelemetry/api (otel.ts) stay in our pipeline.
    enableOpenTelemetrySetup: false,
    // No source context: the lines around a frame are code, and code can hold credentials or
    // personal data written into it. Frames keep file, line and function (as in .NET).
    integrations: (defaults) => defaults.filter((i) => i.name !== "ContextLines"),
  });

  return {
    flush: (timeoutMs: number) => Sentry.flush(timeoutMs),
    close: (timeoutMs: number) => Sentry.close(timeoutMs),
  };
}

// --- Node-specific trace/request resolution (fed into the shared core/sentry-scrub.ts logic) ---

/** The active OTel span's ids, if any -- core/sentry-scrub.ts has no OTel dependency, so this
 *  (the only OTel-specific lookup `startSentry` needs) stays here. */
function resolveActiveTrace(): { traceId: string; spanId: string } | undefined {
  const span = trace.getActiveSpan();
  if (!span) return undefined;
  const ctx = span.spanContext();
  return { traceId: ctx.traceId, spanId: ctx.spanId };
}

/** `otel`'s incoming-request snapshot (otel.ts) covers a plain `node:http` server, which has no
 *  framework request object of its own for Sentry to read. */
function resolveIncomingSnapshot(otel: OtelHandle | undefined): RequestSnapshot | undefined {
  const span = trace.getActiveSpan();
  return span && otel ? otel.incomingRequests.get(span) : undefined;
}

/**
 * Node-specific wrapper kept at this signature for backward compatibility (and because the OTel
 * active-span/`otel` snapshot lookup is Node-only): resolves the snapshot itself, then delegates
 * the actual scrubbing to the shared `core/sentry-scrub.ts` implementation. `allowHeaders`
 * defaults to `SAFE_HEADERS`; the only other caller is this file's own mutation-check test, which
 * passes an intentionally permissive list.
 */
export function scrubRequest(event: Sentry.ErrorEvent, otel: OtelHandle | undefined, allowHeaders: ReadonlySet<string> = SAFE_HEADERS): void {
  scrubRequestCore(event, allowHeaders, resolveIncomingSnapshot(otel));
}

// --- pino/winston breadcrumb bridge (MaskedBreadcrumbs, Pii.RenderMasked for Node) ----------
//
// Pino and Winston format their own message by position (printf-style %s, or just appending
// unused arguments); neither has .NET's named "{Name}" placeholders, and by the time an
// OTel/Sentry log integration sees the record, that formatting has already happened and unused
// arguments are gone. So this package treats the message argument as its own template --
// exactly like the .NET structured-logging convention the rest of this SDK ports -- by
// wrapping the level methods directly, before pino/winston touch them, which is the only point
// the original template and values are both still available.

const LEVEL_METHODS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
const SENTRY_LEVEL: Record<string, Sentry.Breadcrumb["level"]> = {
  trace: "debug",
  debug: "debug",
  info: "info",
  warn: "warning",
  error: "error",
  fatal: "fatal",
  verbose: "debug",
  silly: "debug",
};

function addMaskedBreadcrumb(category: string, level: string, args: unknown[]): void {
  try {
    let template: string | undefined;
    let values: unknown[];
    if (typeof args[0] === "string") {
      template = args[0];
      values = args.slice(1);
    } else if (typeof args[0] === "object" && args[0] !== null && typeof args[1] === "string") {
      template = args[1];
      values = args.slice(2);
    } else {
      return;
    }
    const rendered = renderNaively(template, values);
    const { text } = maskTemplate(template, rendered);
    Sentry.addBreadcrumb({ message: scrubText(text), category, level: SENTRY_LEVEL[level] ?? "info", type: "default" });
  } catch {
    // Never throw into the app's logging call (global constraints).
  }
}

/** Fills "{Name}" placeholders positionally with their natural values -- the rendering a real
 *  logging host would already have done by the time a processor sees the record. */
function renderNaively(template: string, values: unknown[]): string {
  let i = 0;
  return template.replace(/\{\{|\}\}|\{[^{}]*\}/g, (match) => {
    if (match === "{{") return "{";
    if (match === "}}") return "}";
    if (i >= values.length) return match;
    return stringifyValue(values[i++]);
  });
}

function stringifyValue(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (value === null) return "(null)";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function wrapLevelMethods(logger: Record<string, unknown>, category: string): void {
  for (const level of LEVEL_METHODS) {
    const original = logger[level];
    if (typeof original !== "function") continue;
    const bound = original.bind(logger);
    logger[level] = (...args: unknown[]): unknown => {
      addMaskedBreadcrumb(category, level, args);
      return bound(...args);
    };
  }
}

type ModuleExports = Record<string, unknown> & { [Symbol.toStringTag]?: string };

function unwrapEsmDefault(moduleExports: ModuleExports): unknown {
  return moduleExports[Symbol.toStringTag] === "Module" ? moduleExports.default : moduleExports;
}

class LoggerBreadcrumbInstrumentation extends InstrumentationBase {
  constructor() {
    super("amiracle-monitoring-breadcrumbs", "0.1.0", {});
  }

  protected init(): InstrumentationNodeModuleDefinition[] {
    return [
      new InstrumentationNodeModuleDefinition("pino", ["*"], (moduleExports: ModuleExports) => {
        const target = unwrapEsmDefault(moduleExports) as unknown as ((...args: unknown[]) => Record<string, unknown>) &
          Record<string, unknown>;
        const patched = Object.assign(
          (...args: unknown[]) => {
            const logger = target(...args);
            wrapLevelMethods(logger, "pino");
            return logger;
          },
          target,
        ) as unknown as Record<string, unknown>;
        if (typeof patched["pino"] === "function") patched["pino"] = patched;
        if (moduleExports[Symbol.toStringTag] === "Module") {
          moduleExports.default = patched;
          return moduleExports;
        }
        return patched;
      }),
      new InstrumentationNodeModuleDefinition("winston", ["*"], (moduleExports: ModuleExports) => {
        const target = unwrapEsmDefault(moduleExports) as Record<string, unknown> & {
          createLogger: (...args: unknown[]) => Record<string, unknown>;
        };
        const originalCreateLogger = target.createLogger.bind(target);
        target.createLogger = (...args: unknown[]): Record<string, unknown> => {
          const logger = originalCreateLogger(...args);
          wrapLevelMethods(logger, "winston");
          return logger;
        };
        if (moduleExports[Symbol.toStringTag] === "Module") {
          moduleExports.default = target;
          return moduleExports;
        }
        return target;
      }),
    ];
  }
}
