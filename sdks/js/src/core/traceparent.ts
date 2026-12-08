// W3C trace context parsing, shared by the edge tracer and the Node entry (no runtime imports).

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

/** Parses a W3C `traceparent` header (version "00" only, the only version any caller here ever
 *  writes); rejects an all-zero trace or span id, same as the spec's own validity rule. `sampled`
 *  is the flags byte's lowest bit (W3C: `01` = sampled, `00` = not). */
export function parseTraceparent(header: string | null | undefined): { traceId: string; spanId: string; sampled: boolean } | undefined {
  if (!header) return undefined;
  const m = TRACEPARENT_RE.exec(header.trim());
  if (!m) return undefined;
  const traceId = m[1]!.toLowerCase();
  const spanId = m[2]!.toLowerCase();
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined;
  const flags = parseInt(m[3]!, 16);
  return { traceId, spanId, sampled: (flags & 0x1) === 1 };
}
