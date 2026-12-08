// Logs on the edge runtime: console calls made inside a monitored request become log records of
// that request's trace, scrubbed like every other signal (the Node SDK's console/pino bridges
// have no Worker equivalent). pino-style calls, console.info({ ...properties }, "message"), keep
// their properties as attributes. Bounded per request; the console itself is never changed.
import type { LogRecord } from "../core/otlp-json.js";
import { isSensitiveName, scrubText } from "../core/scrub.js";
import { activeSpanId, currentContext, type TraceContext } from "./tracer.js";

/** Per request, as spans are (spec A7): new records are dropped once the buffer is full. */
export const MAX_LOGS_PER_REQUEST = 200;

const buffers = new WeakMap<TraceContext, LogRecord[]>();
const SEVERITY = { debug: 5, log: 9, info: 9, warn: 13, error: 17 } as const;
let bridged = false;

/** Wraps console.debug/log/info/warn/error once per isolate. Outside a request, calls only log. */
export function bridgeConsole(): void {
  if (bridged) return;
  bridged = true;
  for (const method of Object.keys(SEVERITY) as Array<keyof typeof SEVERITY>) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]): void => {
      original(...args);
      try {
        record(SEVERITY[method], args);
      } catch {
        // Telemetry never harms an app.
      }
    };
  }
}

/** The request's records so far, removed from its buffer (a flush sends each once). */
export function takeLogs(ctx: TraceContext): LogRecord[] {
  const logs = buffers.get(ctx) ?? [];
  buffers.delete(ctx);
  return logs;
}

function record(severity: number, args: unknown[]): void {
  const ctx = currentContext();
  if (!ctx) return; // logs go out whatever the trace sampling, as on Node
  const buffer = buffers.get(ctx) ?? [];
  if (buffer.length >= MAX_LOGS_PER_REQUEST) return;
  buffers.set(ctx, buffer);

  let properties: Record<string, unknown> = {};
  let rest = args;
  if (isPlainObject(args[0]) && typeof args[1] === "string") {
    properties = args[0];
    rest = args.slice(1);
  }
  const attributes: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (isSensitiveName(key)) attributes[key] = "****";
    else if (typeof value === "number" || typeof value === "boolean") attributes[key] = value;
    else if (value !== undefined && value !== null) attributes[key] = scrubText(String(value));
  }
  const span = activeSpanId();
  buffer.push({
    timeNs: BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6)),
    severity,
    body: scrubText(rest.map((a) => (typeof a === "string" ? a : safeString(a))).join(" ")),
    traceId: ctx.traceId,
    ...(span ? { spanId: span.spanId } : {}),
    attributes,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

function safeString(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return typeof value === "object" ? JSON.stringify(value) : String(value);
  } catch {
    return String(value);
  }
}
