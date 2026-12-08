// OTLP/HTTP+JSON encoding (global constraints: "OTLP over HTTP only"). Field names follow the
// protobuf JSON mapping's lowerCamelCase (resourceSpans, startTimeUnixNano, ...), the same
// shape the server's own pipeline tests post to the real
// Collector; trace and span IDs travel as lowercase hex strings rather than base64, which the
// Collector's OTLP/JSON receiver also accepts and which keeps a 128-bit trace id readable as
// the 32 hex characters OpenObserve stores it as.

export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  /** OTel SpanKind, restricted to what the SDKs emit: 1=internal, 2=server, 3=client. */
  kind: 1 | 2 | 3;
  startNs: bigint;
  endNs: bigint;
  /** OTel status code: 0=unset, 1=ok, 2=error. */
  status: 0 | 1 | 2;
  attributes: Record<string, string | number | boolean>;
}

export interface LogRecord {
  timeNs: bigint;
  severity: number;
  body: string;
  traceId?: string;
  spanId?: string;
  attributes: Record<string, string | number | boolean>;
}

type AttributeValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };

function encodeValue(value: string | number | boolean): AttributeValue {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  return { stringValue: value };
}

function encodeAttributes(attributes: Record<string, string | number | boolean>): Array<{ key: string; value: AttributeValue }> {
  return Object.entries(attributes).map(([key, value]) => ({ key, value: encodeValue(value) }));
}

function resourceAttributeList(resource: Record<string, string>): Array<{ key: string; value: AttributeValue }> {
  return Object.entries(resource).map(([key, value]) => ({ key, value: { stringValue: value } }));
}

export function encodeTraces(resource: Record<string, string>, spans: SpanRecord[]): string {
  const body = {
    resourceSpans: [
      {
        resource: { attributes: resourceAttributeList(resource) },
        scopeSpans: [
          {
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              name: span.name,
              kind: span.kind,
              startTimeUnixNano: span.startNs.toString(),
              endTimeUnixNano: span.endNs.toString(),
              attributes: encodeAttributes(span.attributes),
              status: { code: span.status },
            })),
          },
        ],
      },
    ],
  };
  return JSON.stringify(body);
}

export function encodeLogs(resource: Record<string, string>, logs: LogRecord[]): string {
  const body = {
    resourceLogs: [
      {
        resource: { attributes: resourceAttributeList(resource) },
        scopeLogs: [
          {
            logRecords: logs.map((log) => ({
              timeUnixNano: log.timeNs.toString(),
              severityNumber: log.severity,
              body: { stringValue: log.body },
              ...(log.traceId ? { traceId: log.traceId } : {}),
              ...(log.spanId ? { spanId: log.spanId } : {}),
              attributes: encodeAttributes(log.attributes),
            })),
          },
        ],
      },
    ],
  };
  return JSON.stringify(body);
}

/** One histogram data point: a single request's duration, as the edge runtime records it. */
export interface HistogramPoint {
  name: string;
  unit: string;
  startNs: bigint;
  endNs: bigint;
  value: number;
  bounds: number[];
  attributes: Record<string, string | number | boolean>;
}

/** OTLP/JSON metrics: each point a delta histogram of one observation. */
export function encodeMetrics(resource: Record<string, string>, points: HistogramPoint[]): string {
  const body = {
    resourceMetrics: [
      {
        resource: { attributes: resourceAttributeList(resource) },
        scopeMetrics: [
          {
            metrics: points.map((p) => {
              const bucket = p.bounds.findIndex((b) => p.value <= b);
              const counts = Array.from({ length: p.bounds.length + 1 }, (_, i) => (i === (bucket < 0 ? p.bounds.length : bucket) ? "1" : "0"));
              return {
                name: p.name,
                unit: p.unit,
                histogram: {
                  aggregationTemporality: 1, // delta
                  dataPoints: [
                    {
                      startTimeUnixNano: p.startNs.toString(),
                      timeUnixNano: p.endNs.toString(),
                      count: "1",
                      sum: p.value,
                      min: p.value,
                      max: p.value,
                      bucketCounts: counts,
                      explicitBounds: p.bounds,
                      attributes: encodeAttributes(p.attributes),
                    },
                  ],
                },
              };
            }),
          },
        ],
      },
    ],
  };
  return JSON.stringify(body);
}
