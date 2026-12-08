// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anonymizeUrl } from "../../src/core/anonymize.js";
import type { VitalsConfig } from "../../src/browser/vitals.js";

// web-vitals' onLCP/onINP/... each take a callback and call it (possibly asynchronously, e.g.
// after a user interaction) with a Metric; stub them so the test controls exactly when and with
// what each fires, instead of trying to simulate a real LCP paint in happy-dom.
let lcpCallback: ((metric: unknown) => void) | undefined;
vi.mock("web-vitals/onLCP.js", () => ({
  onLCP: (cb: (metric: unknown) => void) => {
    lcpCallback = cb;
  },
}));
vi.mock("web-vitals/onINP.js", () => ({ onINP: () => undefined }));
vi.mock("web-vitals/onCLS.js", () => ({ onCLS: () => undefined }));
vi.mock("web-vitals/onFCP.js", () => ({ onFCP: () => undefined }));
vi.mock("web-vitals/onTTFB.js", () => ({ onTTFB: () => undefined }));

import { startVitals } from "../../src/browser/vitals.js";

function config(overrides: Partial<VitalsConfig> = {}): VitalsConfig {
  return {
    resource: { app: "site", env: "prod", release: "1.0.0" },
    transport: "tunnel",
    tunnel: "/_m",
    anonymize: (url) => anonymizeUrl(url),
    ...overrides,
  };
}

describe("vitals", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    lcpCallback = undefined;
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a simulated LCP sends a web_vital log record with the anonymized route", async () => {
    window.history.pushState(null, "", "/offer/1234567");
    await startVitals(config());
    expect(lcpCallback).toBeDefined();

    lcpCallback!({ name: "LCP", value: 2500, rating: "good" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/_m/l");
    const body = JSON.parse(init.body as string);
    const record = body.resourceLogs[0].scopeLogs[0].logRecords[0];
    const attrs = Object.fromEntries(record.attributes.map((a: { key: string; value: Record<string, unknown> }) => [a.key, Object.values(a.value)[0]]));
    expect(attrs["event.name"]).toBe("web_vital");
    expect(attrs.name).toBe("LCP");
    // encodeAttributes (core/otlp-json.ts) wire-encodes an integer as "intValue": "<string>" per
    // OTLP/JSON's protobuf int64 mapping, so the attribute comes back as the string "2500".
    expect(Number(attrs.value)).toBe(2500);
    expect(attrs.rating).toBe("good");
    expect(attrs.route).toBe("/offer/:id");
  });

  it("direct mode posts to <ingestUrl>/v1/logs with the public key as a bearer token", async () => {
    await startVitals(config({ transport: "direct", ingestUrl: "https://ingest.example.com", publicKey: "amk_pub_abc" }));
    lcpCallback!({ name: "LCP", value: 1000, rating: "good" });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://ingest.example.com/v1/logs");
    expect(init.headers.authorization).toBe("Bearer amk_pub_abc");
  });
});
