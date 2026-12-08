// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetNavigationStateForTests } from "../../src/browser/navigation.js";

// Hoisted mocks for the two heavy, feature-gated modules (errors: @sentry/browser; traces: the
// OpenTelemetry web SDK). Both flags track whether their module's dynamic `import()` ever
// resolved -- the only reliable way to prove "never imported" from outside the module itself
// (brief Step 3/4: "traces: false -> the OpenTelemetry web modules are never imported (assert
// via a module-load spy)").
const tracesImported = vi.fn();
const errorsImported = vi.fn();

vi.mock("../../src/browser/traces.js", () => {
  tracesImported();
  return { startTraces: vi.fn(() => ({ shutdown: vi.fn() })) };
});
vi.mock("../../src/browser/errors.js", () => {
  errorsImported();
  return { startErrors: vi.fn(() => ({ captureError: vi.fn() })) };
});

import { buildIgnoreUrls, captureError, initMonitoring, resetMonitoringStateForTests, track } from "../../src/browser/index.js";

type ResolvedConfigForIgnoreUrls = Parameters<typeof buildIgnoreUrls>[0];

function ignoreUrlsConfig(overrides: Partial<ResolvedConfigForIgnoreUrls> = {}): ResolvedConfigForIgnoreUrls {
  return {
    app: "site",
    env: "prod",
    release: "1.0.0",
    transport: "tunnel",
    tunnel: "/_m",
    errors: true,
    analytics: true,
    vitals: true,
    traces: true,
    replay: true,
    traceSampleRatio: 1,
    tracePropagation: [],
    anonymize: (url: string) => url,
    respectDoNotTrack: true,
    resource: {},
    events: undefined,
    ...overrides,
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("browser index", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetMonitoringStateForTests();
    resetNavigationStateForTests();
    tracesImported.mockClear();
    errorsImported.mockClear();
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(window.navigator, "doNotTrack", { value: undefined, configurable: true });
    window.history.pushState(null, "", "/");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("every feature switched off makes no network calls", async () => {
    initMonitoring({ app: "site", errors: false, analytics: false, vitals: false, traces: false });
    await flushMicrotasks();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(tracesImported).not.toHaveBeenCalled();
    expect(errorsImported).not.toHaveBeenCalled();
  });

  it("traces: false never imports the OpenTelemetry web modules", async () => {
    initMonitoring({ app: "site", traces: false, errors: false, analytics: false, vitals: false });
    await flushMicrotasks();

    expect(tracesImported).not.toHaveBeenCalled();
  });

  it("traces are off by default (decision 2026-10-31): omitting the option never imports them", async () => {
    initMonitoring({ app: "site", errors: false, analytics: false, vitals: false });
    await flushMicrotasks();

    expect(tracesImported).not.toHaveBeenCalled();
  });

  it("traces: true does import them (proves the spy above is meaningful)", async () => {
    initMonitoring({ app: "site", traces: true, errors: false, analytics: false, vitals: false });
    await flushMicrotasks();

    expect(tracesImported).toHaveBeenCalledTimes(1);
  });

  it("calling initMonitoring twice sends exactly one initial page view and installs one set of listeners (Review Focus 1)", async () => {
    initMonitoring({ app: "site", errors: false, vitals: false, traces: false });
    initMonitoring({ app: "site-again", errors: false, vitals: false, traces: false }); // second call: ignored entirely
    await flushMicrotasks();

    const pageViewCalls = fetchMock.mock.calls.filter((call: unknown[]) => call[0] === "/_m/a");
    expect(pageViewCalls).toHaveLength(1);

    fetchMock.mockClear();
    window.history.pushState(null, "", "/pricing");
    // If two sets of listeners had been installed, this would have fired the page view twice.
    const secondPageViewCalls = fetchMock.mock.calls.filter((call: unknown[]) => call[0] === "/_m/a");
    expect(secondPageViewCalls).toHaveLength(1);
  });

  it("navigator.doNotTrack disables analytics while errors and traces still run (review fix 4)", async () => {
    Object.defineProperty(window.navigator, "doNotTrack", { value: "1", configurable: true });

    // `tracesImported`/`errorsImported` (the module-load spies above) only fire the first time
    // each module is ever dynamically imported in this file -- a cached re-import does not
    // re-run the mock factory -- so this test reads the actual mock *functions'* call counts
    // instead, which is accurate regardless of which earlier test first triggered the import.
    const { startTraces } = await import("../../src/browser/traces.js");
    const { startErrors } = await import("../../src/browser/errors.js");
    const startTracesMock = startTraces as ReturnType<typeof vi.fn>;
    const startErrorsMock = startErrors as ReturnType<typeof vi.fn>;
    const tracesCallsBefore = startTracesMock.mock.calls.length;
    const errorsCallsBefore = startErrorsMock.mock.calls.length;

    initMonitoring({ app: "site", vitals: false, traces: true });
    await flushMicrotasks();

    // The initial page view (tunnel's /a) must never have been sent.
    expect(fetchMock.mock.calls.some((call: unknown[]) => call[0] === "/_m/a")).toBe(false);

    // Traces reads nothing about DNT at all: it still starts, same as without DNT set.
    expect(startTracesMock.mock.calls.length).toBe(tracesCallsBefore + 1);

    // Errors still wired up regardless of DNT: a captured error actually reaches the (mocked)
    // errors module's captureError, not just "the module was imported".
    expect(startErrorsMock.mock.calls.length).toBe(errorsCallsBefore + 1);
    const errorsHandle = startErrorsMock.mock.results[errorsCallsBefore]!.value as { captureError: ReturnType<typeof vi.fn> };
    captureError(new Error("boom"));
    expect(errorsHandle.captureError).toHaveBeenCalledTimes(1);
    expect(errorsHandle.captureError).toHaveBeenCalledWith(expect.any(Error));
  });
});

describe("browser index: direct mode credential checks (controller ruling R11, review fix 6)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let startTracesMock: ReturnType<typeof vi.fn>;
  let startErrorsMock: ReturnType<typeof vi.fn>;

  // `tracesImported`/`errorsImported` (the describe block above) only fire the first time each
  // module is ever dynamically imported in this FILE -- by the time this describe block runs,
  // both are already cached from earlier tests, so a stale "not called" reading would pass
  // vacuously even if a bug made this test start the feature anyway. Call counts on the actual
  // mock functions are accurate regardless of import order across describe blocks.
  beforeEach(async () => {
    resetMonitoringStateForTests();
    resetNavigationStateForTests();
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(window.navigator, "doNotTrack", { value: undefined, configurable: true });
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    startTracesMock = (await import("../../src/browser/traces.js")).startTraces as ReturnType<typeof vi.fn>;
    startErrorsMock = (await import("../../src/browser/errors.js")).startErrors as ReturnType<typeof vi.fn>;
    startTracesMock.mockClear();
    startErrorsMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    warnSpy.mockRestore();
  });

  it("errors are off in direct mode without a dsn, with one console.warn naming it", async () => {
    initMonitoring({ app: "site", transport: "direct", analytics: false, vitals: false, traces: false });
    await flushMicrotasks();

    expect(startErrorsMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("errors are off in direct mode: dsn is not set"));
  });

  it("analytics is off in direct mode without umamiWebsiteId, with one console.warn naming it", async () => {
    initMonitoring({
      app: "site",
      transport: "direct",
      umamiUrl: "https://umami.example.com",
      errors: false,
      vitals: false,
      traces: false,
    });
    await flushMicrotasks();

    track("offer_sent");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("analytics are off in direct mode: umamiWebsiteId is not set"));
  });

  it("vitals and traces are off in direct mode without a publicKey, and never send unauthenticated", async () => {
    initMonitoring({
      app: "site",
      transport: "direct",
      ingestUrl: "https://ingest.example.com",
      errors: false,
      analytics: false,
      traces: true,
    });
    await flushMicrotasks();

    expect(startTracesMock).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some((call: unknown[]) => String(call[0]).includes("ingest.example.com"))).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("vitals are off in direct mode: publicKey is not set"));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("traces are off in direct mode: publicKey is not set"));
  });

  it("direct mode with every credential set starts every feature with no warnings", async () => {
    initMonitoring({
      app: "site",
      transport: "direct",
      dsn: "https://key@o0.example.com/1",
      umamiUrl: "https://umami.example.com",
      umamiWebsiteId: "web-123",
      ingestUrl: "https://ingest.example.com",
      publicKey: "amk_pub_abc",
      traces: true,
    });
    await flushMicrotasks();

    expect(startErrorsMock).toHaveBeenCalledTimes(1);
    expect(startTracesMock).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("browser index: track() event allow-list (controller ruling R9, review fix 7)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetMonitoringStateForTests();
    resetNavigationStateForTests();
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(window.navigator, "doNotTrack", { value: undefined, configurable: true });
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    warnSpy.mockRestore();
  });

  it("drops a track() name outside the configured events list, warning once per distinct name", async () => {
    initMonitoring({ app: "site", errors: false, vitals: false, traces: false, events: ["offer_sent"] });
    await flushMicrotasks();
    fetchMock.mockClear();

    track("totally_unexpected_name");
    track("totally_unexpected_name"); // same name again: no second warning
    track("offer_sent"); // in the list: sent normally

    const sentNames = fetchMock.mock.calls
      .filter((call: unknown[]) => call[0] === "/_m/a")
      .map((call: unknown[]) => JSON.parse((call[1] as RequestInit).body as string).payload.name);
    expect(sentNames).toEqual(["offer_sent"]);
    expect(warnSpy.mock.calls.filter((c: unknown[]) => String(c[0]).includes("totally_unexpected_name"))).toHaveLength(1);
  });

  it("accepts any event name when events is not configured", async () => {
    initMonitoring({ app: "site", errors: false, vitals: false, traces: false });
    await flushMicrotasks();
    fetchMock.mockClear();

    track("anything_at_all");

    const sentNames = fetchMock.mock.calls
      .filter((call: unknown[]) => call[0] === "/_m/a")
      .map((call: unknown[]) => JSON.parse((call[1] as RequestInit).body as string).payload.name);
    expect(sentNames).toEqual(["anything_at_all"]);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("browser index: buildIgnoreUrls (controller ruling R10, review fix round 2)", () => {
  it("tunnel mode: only the tunnel prefix", () => {
    const urls = buildIgnoreUrls(ignoreUrlsConfig({ transport: "tunnel", tunnel: "/_m" }));

    expect(urls).toHaveLength(1);
    expect("http://localhost:3000/_m/t").toMatch(urls[0] as RegExp);
    expect("http://localhost:3000/_m/a").toMatch(urls[0] as RegExp);
    expect("http://localhost:3000/other").not.toMatch(urls[0] as RegExp);
  });

  it("direct mode: exactly the three scoped patterns (ingest /v1/, Umami /api/send, DSN's own ingest path)", () => {
    const urls = buildIgnoreUrls(
      ignoreUrlsConfig({
        transport: "direct",
        ingestUrl: "https://ingest.example.com",
        umamiUrl: "https://umami.example.com",
        dsn: "https://key@errors.example.com/7",
      }),
    );

    expect(urls).toHaveLength(3);
    expect("https://ingest.example.com/v1/traces").toMatch(urls[0] as RegExp);
    expect("https://umami.example.com/api/send").toMatch(urls[1] as RegExp);
    expect("https://errors.example.com/api/7/envelope/").toMatch(urls[2] as RegExp);
  });

  it("the DSN pattern is scoped to that project's ingest path, not the whole host (review fix round 2)", () => {
    const urls = buildIgnoreUrls(ignoreUrlsConfig({ transport: "direct", dsn: "https://key@errors.example.com/7" }));
    const dsnPattern = urls[0] as RegExp;

    // The app's own API, sharing the same host as its error ingest (e.g. GlitchTip behind the
    // app's own domain) -- must keep its spans.
    expect("https://errors.example.com/api/orders").not.toMatch(dsnPattern);
    // The DSN's own envelope endpoint -- must be ignored.
    expect("https://errors.example.com/api/7/envelope/").toMatch(dsnPattern);
  });
});
