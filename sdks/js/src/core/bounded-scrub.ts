// One bounded scrubber for browser, Node and edge (review C1). The Sentry console integration
// hands the RAW `console.*` arguments to beforeBreadcrumb synchronously, inside the app's own
// log call, so the cost here is paid by the app: depth, array items, object keys and string
// length are all capped, and binary data is never iterated.

import { isSensitiveName, scrubText } from "./scrub.js";

export const MAX_FIELD_LENGTH = 300;
export const MAX_ARRAY_ITEMS = 5;
export const MAX_OBJECT_KEYS = 10;
export const MAX_DEPTH = 3;
/** Top-level breadcrumb `data` keys kept (the nested limit is {@link MAX_OBJECT_KEYS}). */
export const MAX_TOP_LEVEL_KEYS = 20;

export function capLength(text: string, max: number = MAX_FIELD_LENGTH): string {
  return text.length > max ? text.slice(0, max) + "…[truncated]" : text;
}

export interface BoundedOptions {
  /** How an Error is kept: `"message"` (its scrubbed message string) or `"object"`
   *  (`{name, message, stack}`, all scrubbed and capped). */
  error?: "message" | "object";
}

/** Scrubs and bounds one non-top-level value. Credential-named object keys are dropped, strings
 *  go through `scrubText` plus a hard cap, arrays/objects are cut to a few items/keys and a few
 *  levels, and Buffers/TypedArrays/ArrayBuffers become `[binary N bytes]` without being read. */
export function scrubBounded(value: unknown, depth = 0, options: BoundedOptions = {}): unknown {
  if (typeof value === "string") return capLength(scrubText(value));
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "object") {
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      return `[binary ${(value as { byteLength: number }).byteLength} bytes]`;
    }
    if (value instanceof Error) {
      if (options.error !== "object") return capLength(scrubText(value.message));
      const out: Record<string, unknown> = { name: capLength(value.name), message: capLength(scrubText(value.message)) };
      if (value.stack) out["stack"] = capLength(scrubText(value.stack.slice(0, 4000)), 2000);
      if (depth < MAX_DEPTH) copyKeys(value, out, depth, options);
      return out;
    }
    if (depth >= MAX_DEPTH) return "[truncated]";
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      const n = Math.min(value.length, MAX_ARRAY_ITEMS);
      for (let i = 0; i < n; i++) out.push(scrubBounded(value[i], depth + 1, options));
      return out;
    }
    const out: Record<string, unknown> = {};
    copyKeys(value as Record<string, unknown>, out, depth, options);
    return out;
  }
  return capLength(scrubText(String(value))); // function, symbol, bigint
}

function copyKeys(source: object, out: Record<string, unknown>, depth: number, options: BoundedOptions, max = MAX_OBJECT_KEYS): void {
  let count = 0;
  for (const key in source) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    if (isSensitiveName(key)) continue;
    if (count >= max) break;
    count++;
    out[key] = scrubBounded((source as Record<string, unknown>)[key], depth + 1, options);
  }
}

/** Scrubs and bounds an object of top-level entries (a breadcrumb's `data`, an event's `extra`):
 *  at most {@link MAX_TOP_LEVEL_KEYS} keys, each value through {@link scrubBounded}. */
export function scrubBoundedRecord(
  record: Record<string, unknown>,
  options: BoundedOptions = {},
  valueFor?: (key: string, value: unknown) => unknown,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    if (isSensitiveName(key)) continue;
    if (count >= MAX_TOP_LEVEL_KEYS) break;
    count++;
    out[key] = valueFor ? valueFor(key, record[key]) : scrubBounded(record[key], 0, options);
  }
  return out;
}
