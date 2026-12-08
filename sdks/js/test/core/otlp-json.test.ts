import { describe, expect, it } from "vitest";
import { resolveSettings } from "../../src/core/settings.js";
import { resourceAttributes } from "../../src/core/identity.js";
import { encodeLogs, encodeTraces, type LogRecord, type SpanRecord } from "../../src/core/otlp-json.js";

function hex(bytes: number): string {
  let s = "";
  for (let i = 0; i < bytes; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

describe("encodeTraces / encodeLogs (pure encoding, no network)", () => {
  const settings = resolveSettings({ AMIRACLE_APP: "orders", AMIRACLE_ENV: "production", AMIRACLE_RELEASE: "1.2.3" });

  it("round-trips a 128-bit trace id as 32 hex characters", () => {
    const traceId = hex(32);
    const span: SpanRecord = {
      traceId, spanId: hex(16), name: "GET /orders", kind: 2,
      startNs: 1_000_000_000n, endNs: 1_000_002_000n, status: 1,
      attributes: {},
    };
    const json = JSON.parse(encodeTraces(resourceAttributes(settings, "orders-api"), [span]));

    const encoded = json.resourceSpans[0].scopeSpans[0].spans[0].traceId;
    expect(encoded).toBe(traceId);
    expect(encoded).toHaveLength(32);
    expect(encoded).toMatch(/^[0-9a-f]{32}$/);
  });

  it("keeps attribute types (string, number, boolean)", () => {
    const span: SpanRecord = {
      traceId: hex(32), spanId: hex(16), name: "op", kind: 1,
      startNs: 0n, endNs: 1n, status: 0,
      attributes: { "http.method": "GET", "http.status_code": 200, "cache.hit": true },
    };
    const json = JSON.parse(encodeTraces(resourceAttributes(settings), [span]));
    const attrs = json.resourceSpans[0].scopeSpans[0].spans[0].attributes as Array<{ key: string; value: Record<string, unknown> }>;
    const byKey = Object.fromEntries(attrs.map((a) => [a.key, a.value]));

    expect(byKey["http.method"]).toEqual({ stringValue: "GET" });
    expect(byKey["http.status_code"]).toEqual({ intValue: "200" });
    expect(byKey["cache.hit"]).toEqual({ boolValue: true });
  });

  it("encodes resource identity attributes (app, env, release) without service.name unless given", () => {
    const attrs = resourceAttributes(settings);
    expect(attrs.app).toBe("orders");
    expect(attrs.env).toBe("production");
    expect(attrs.release).toBe("1.2.3");
    expect(attrs["deployment.environment.name"]).toBe("production");
    expect(attrs["service.version"]).toBe("1.2.3");
    expect(attrs["service.name"]).toBeUndefined();
  });

  it("includes a log record with its body and attributes", () => {
    const log: LogRecord = {
      timeNs: 1_700_000_000_000_000_000n, severity: 9, body: "hello",
      traceId: hex(32), spanId: hex(16), attributes: { marker: "m-1" },
    };
    const json = JSON.parse(encodeLogs(resourceAttributes(settings), [log]));
    const record = json.resourceLogs[0].scopeLogs[0].logRecords[0];

    expect(record.body).toEqual({ stringValue: "hello" });
    expect(record.severityNumber).toBe(9);
    expect(record.traceId).toBe(log.traceId);
  });
});
