import { describe, expect, it } from "vitest";
import { isLoopback, resolveSettings } from "../../src/core/settings.js";

describe("resolveSettings", () => {
  it("with no settings is enabled, exports nowhere, and falls back to unknown-app", () => {
    const s = resolveSettings({});

    expect(s.enabled).toBe(true);
    expect(s.ingestEndpoint).toBeUndefined();
    expect(s.app).toBe("unknown-app");
    expect(s.warnings).toEqual([]);
  });

  it("kebab-cases overrides.defaultApp when AMIRACLE_APP is absent", () => {
    const s = resolveSettings({}, { defaultApp: "Contoso.Orders.Api" });

    expect(s.app).toBe("contoso-orders-api");
  });

  it("prefers AMIRACLE_APP over defaultApp", () => {
    const s = resolveSettings({ AMIRACLE_APP: "orders" }, { defaultApp: "Contoso.Orders.Api" });

    expect(s.app).toBe("orders");
  });

  it.each([
    ["0,5", "AMIRACLE_TRACE_SAMPLE_RATIO"],
    ["1.5", "TraceSampleRatio"],
  ])("a bad AMIRACLE_TRACE_SAMPLE_RATIO '%s' falls back to 1 and warns naming %s", (value, mentioned) => {
    const s = resolveSettings({ AMIRACLE_TRACE_SAMPLE_RATIO: value });

    expect(s.traceSampleRatio).toBe(1);
    expect(s.warnings.some((w) => w.includes(mentioned))).toBe(true);
  });

  it.each([
    ["true", true], ["1", true], ["yes", true], ["on", true],
    ["TRUE", true], ["Yes", true], ["ON", true],
    ["false", false], ["0", false], ["no", false], ["off", false],
    ["FALSE", false], ["No", false], ["OFF", false],
  ])("AMIRACLE_ENABLED '%s' parses to %s", (value, expected) => {
    const s = resolveSettings({ AMIRACLE_ENABLED: value });

    expect(s.enabled).toBe(expected);
  });

  it("an unparseable AMIRACLE_ENABLED stays enabled and warns", () => {
    const s = resolveSettings({ AMIRACLE_ENABLED: "maybe" });

    expect(s.enabled).toBe(true);
    expect(s.warnings.some((w) => w.includes("AMIRACLE_ENABLED"))).toBe(true);
  });

  it("a non-absolute AMIRACLE_INGEST_ENDPOINT is dropped with a warning", () => {
    const s = resolveSettings({ AMIRACLE_INGEST_ENDPOINT: "ingest.example.com" });

    expect(s.ingestEndpoint).toBeUndefined();
    expect(s.warnings.some((w) => w.includes("AMIRACLE_INGEST_ENDPOINT"))).toBe(true);
  });

  it("an endpoint with a query string is dropped with a warning", () => {
    const s = resolveSettings({
      AMIRACLE_APP: "orders",
      AMIRACLE_INGEST_KEY: "amk_srv_" + "a".repeat(24),
      AMIRACLE_INGEST_ENDPOINT: "https://x/?a=1",
    });

    expect(s.ingestEndpoint).toBeUndefined();
    expect(s.warnings.some((w) => w.includes("IngestEndpoint"))).toBe(true);
  });

  it("an endpoint with credentials is dropped, and the warning never carries the password", () => {
    const s = resolveSettings({
      AMIRACLE_APP: "orders",
      AMIRACLE_INGEST_KEY: "amk_srv_" + "a".repeat(24),
      AMIRACLE_INGEST_ENDPOINT: "https://user:pw@x",
    });

    expect(s.ingestEndpoint).toBeUndefined();
    expect(s.warnings.some((w) => w.includes("IngestEndpoint"))).toBe(true);
    expect(s.warnings.some((w) => w.includes("pw"))).toBe(false);
  });

  it("a non-loopback endpoint without a key is dropped with a warning", () => {
    const s = resolveSettings({ AMIRACLE_APP: "orders", AMIRACLE_INGEST_ENDPOINT: "https://ingest.example.com" });

    expect(s.ingestEndpoint).toBeUndefined();
    expect(s.warnings.some((w) => w.includes("AMIRACLE_INGEST_KEY is not"))).toBe(true);
  });

  it("a code-level ingestEndpoint override applies even when AMIRACLE_INGEST_ENDPOINT is unset (Task 2 regression)", () => {
    const s = resolveSettings({}, { ingestEndpoint: new URL("http://127.0.0.1:4318"), ingestKey: "amk_srv_" + "a".repeat(24) });

    expect(s.ingestEndpoint?.toString()).toBe("http://127.0.0.1:4318/");
  });

  it("a code-level sentryDsn override applies even when SENTRY_DSN is unset (Task 2 regression)", () => {
    const s = resolveSettings({}, { sentryDsn: "https://key@host/1" });

    expect(s.sentryDsn).toBe("https://key@host/1");
  });

  it("a loopback endpoint is kept even without a key", () => {
    const s = resolveSettings({ AMIRACLE_APP: "orders", AMIRACLE_INGEST_ENDPOINT: "http://127.0.0.1:4318" });

    expect(s.ingestEndpoint?.toString()).toBe("http://127.0.0.1:4318/");
    expect(s.warnings).toEqual([]);
  });

  it.each([
    ["https://k@h/1/", "https://k@h/1"],
    ["https://:s@h/1", undefined],
  ])("normalizes or rejects the Sentry DSN (%s)", (dsn, expected) => {
    const s = resolveSettings({ SENTRY_DSN: dsn });

    expect(s.sentryDsn).toBe(expected);
    if (expected === undefined) expect(s.warnings.some((w) => w.includes("SENTRY_DSN"))).toBe(true);
  });
});

describe("isLoopback", () => {
  it.each([
    ["http://127.0.0.1:4318", true],
    ["http://localhost:4318", true],
    ["http://LOCALHOST:4318", true],
    ["http://[::1]:4318", true],
    ["https://ingest.example.com", false],
  ])("%s -> %s", (url, expected) => {
    expect(isLoopback(new URL(url))).toBe(expected);
  });
});
