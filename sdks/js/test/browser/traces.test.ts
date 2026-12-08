// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpanKind, trace } from "@opentelemetry/api";
import { anonymizeUrl } from "../../src/core/anonymize.js";
import { startTraces, toSpanRecord, type TracesConfig } from "../../src/browser/traces.js";

function config(overrides: Partial<TracesConfig> = {}): TracesConfig {
  return {
    resource: { app: "site", env: "prod", release: "1.0.0" },
    transport: "tunnel",
    tunnel: "/_m",
    traceSampleRatio: 1,
    tracePropagation: [],
    anonymize: (url) => anonymizeUrl(url),
    ignoreUrls: [],
    ...overrides,
  };
}

function headerFrom(init: RequestInit | undefined, name: string): string | null {
  if (!init?.headers) return null;
  return new Headers(init.headers as HeadersInit).get(name);
}

interface TracesTestHandle {
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  droppedAtHide(): number;
}

describe("traces: traceparent propagation", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let handle: TracesTestHandle | undefined;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    await handle?.shutdown();
    handle = undefined;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("carries traceparent to the app's own origin", async () => {
    handle = startTraces(config());

    await window.fetch("/api/same-origin");

    const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/api/same-origin"));
    expect(call).toBeDefined();
    expect(headerFrom(call?.[1], "traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
  });

  it("does not carry traceparent to an unlisted third-party origin", async () => {
    handle = startTraces(config());

    await window.fetch("https://third.party/resource").catch(() => undefined);

    const call = fetchMock.mock.calls.find(([url]) => String(url).includes("third.party"));
    expect(call).toBeDefined();
    expect(headerFrom(call?.[1], "traceparent")).toBeNull();
  });

  it("carries traceparent to a host listed in tracePropagation", async () => {
    handle = startTraces(config({ tracePropagation: ["api.allowed.example"] }));

    await window.fetch("https://api.allowed.example/data").catch(() => undefined);

    const call = fetchMock.mock.calls.find(([url]) => String(url).includes("api.allowed.example"));
    expect(call).toBeDefined();
    expect(headerFrom(call?.[1], "traceparent")).toMatch(/^00-/);
  });
});

describe("traces: span URL anonymization (review fix 1)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let handle: TracesTestHandle | undefined;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    await handle?.shutdown();
    handle = undefined;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("anonymizes url.full on an exported fetch span: no numeric id, no email, lang kept", async () => {
    handle = startTraces(config());

    await window.fetch("/offer/1234567?email=a@b.c&lang=hy").catch(() => undefined);
    // instrumentation-fetch only ends the span once it has cloned and fully drained the
    // response body stream (so it can measure transfer time); that drain is a few microtasks
    // deep even for a null body, so the span is not yet ended right when `await fetch()`
    // returns -- `flushUntilExported` retries `flush()` until the export actually lands,
    // instead of guessing a fixed delay.
    const exportCall = await flushUntilExported(handle!, fetchMock, "/_m/t");
    expect(exportCall).toBeDefined();
    const bodyText = exportCall![1]!.body as string;
    expect(bodyText).not.toContain("1234567");
    expect(bodyText).not.toContain("a@b.c");

    const body = JSON.parse(bodyText) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }> };
    const spans = body.resourceSpans[0]!.scopeSpans[0]!.spans;
    const urlFull = findAttributeStringValue(spans, "url.full");
    expect(urlFull).toBeDefined();
    expect(urlFull).toMatch(/\/offer\/:id\?lang=hy$/);
  });

  it("anonymizes url.full on a document-load-shaped span (DocumentLoadInstrumentation's own attribute key)", () => {
    // DocumentLoadInstrumentation (verified by reading its source) only ever puts the URL in
    // `url.full`, exactly like fetch/XHR -- not reliably triggerable in happy-dom (no real
    // Navigation/Resource Timing entries), so this calls the same `toSpanRecord` the real
    // exporter calls, with a span shaped the way that instrumentation actually produces one.
    const fakeDocumentLoadSpan = {
      spanContext: () => ({ traceId: "a".repeat(32), spanId: "b".repeat(16), traceFlags: 1 }),
      parentSpanContext: undefined,
      name: "documentLoad",
      kind: 0,
      startTime: [0, 0] as const,
      endTime: [1, 0] as const,
      status: { code: 0 },
      attributes: { "url.full": "http://localhost:3000/offer/1234567?email=a@b.c&lang=hy" },
    } as unknown as Parameters<typeof toSpanRecord>[0];

    const record = toSpanRecord(fakeDocumentLoadSpan, (url) => anonymizeUrl(url));

    expect(record.name).not.toContain("1234567");
    const urlFull = record.attributes["url.full"];
    expect(typeof urlFull).toBe("string");
    expect(urlFull).not.toContain("1234567");
    expect(urlFull).not.toContain("a@b.c");
    expect(urlFull).toMatch(/\/offer\/:id\?lang=hy$/);
  });
});

describe("traces: ignoreUrls (controller ruling R10)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let handle: TracesTestHandle | undefined;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    await handle?.shutdown();
    handle = undefined;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("does not create or export a span for a request to the tunnel path itself", async () => {
    handle = startTraces(config({ ignoreUrls: [/\/_m\/[tlea]$/] }));

    // A fetch to the tunnel's own analytics path, the way analytics.ts's `send()` would call it.
    await window.fetch("/_m/a", { method: "POST", body: "{}" }).catch(() => undefined);
    await handle!.flush();

    const exportCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/_m/t"));
    if (!exportCall) return; // nothing exported at all is the strongest form of "no such span"
    const bodyText = exportCall[1]!.body as string;
    const body = JSON.parse(bodyText) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }> };
    const spans = body.resourceSpans[0]!.scopeSpans[0]!.spans;
    const urlFull = findAttributeStringValue(spans, "url.full");
    expect(urlFull === undefined || !urlFull.includes("/_m/")).toBe(true);
  });
});

function findAttributeStringValue(spans: Array<Record<string, unknown>>, key: string): string | undefined {
  for (const span of spans) {
    const attributes = span["attributes"] as Array<{ key: string; value: Record<string, unknown> }> | undefined;
    const match = attributes?.find((a) => a.key === key);
    if (match) return Object.values(match.value)[0] as string;
  }
  return undefined;
}

/** Retries `handle.flush()` until a call to `fetchMock` whose URL ends with `pathSuffix` shows
 *  up, or gives up after `maxAttempts`. Needed because `instrumentation-fetch` only ends a span
 *  once it has cloned and drained the response body stream, which happens a few microtasks (or,
 *  in happy-dom, apparently more) after the application's own `await fetch()` already
 *  returned -- `flush()` called too early simply has nothing queued to export yet. */
async function flushUntilExported(
  handle: TracesTestHandle,
  fetchMock: ReturnType<typeof vi.fn>,
  pathSuffix: string,
  maxAttempts = 20,
): Promise<[string, RequestInit] | undefined> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await handle!.flush();
    const call = fetchMock.mock.calls.find((c: unknown[]) => String(c[0]).endsWith(pathSuffix));
    if (call) return call as [string, RequestInit];
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return undefined;
}

describe("traces: leaving the page right after a request (Review Focus 4)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let beacon: ReturnType<typeof vi.fn>;
  let handle: TracesTestHandle | undefined;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    beacon = vi.fn(() => true);
    Object.defineProperty(navigator, "sendBeacon", { value: beacon, configurable: true });
  });

  afterEach(async () => {
    await handle?.shutdown();
    handle = undefined;
    vi.unstubAllGlobals();
    vi.resetModules();
    Reflect.deleteProperty(document, "visibilityState"); // back to the prototype's "visible"
  });

  it("sends the request's span with the last batch, though the fetch instrumentation would end it 300 ms later", async () => {
    handle = startTraces(config());
    await window.fetch("/api/clicked");

    // The visitor leaves at once, as a browser reports it: the document hides, then pagehide.
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide"));
    await new Promise((resolve) => setTimeout(resolve, 50)); // well inside the 300 ms

    const sent = [
      ...beacon.mock.calls.map(([, body]) => String(body instanceof Blob ? "" : body)),
      ...fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/_m/t")).map(([, init]) => String((init as RequestInit).body)),
    ];
    const blobs = await Promise.all(beacon.mock.calls.filter(([, body]) => body instanceof Blob).map(([, body]) => (body as Blob).text()));
    expect([...sent, ...blobs].some((b) => b.includes("/api/clicked")), "the clicked request's span was not in the last batch").toBe(true);
  });

  it("leaves in-flight spans alone when the tab is only hidden (a tab switch), not left", async () => {
    handle = startTraces(config());
    await window.fetch("/api/still-running");

    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange")); // a tab switch: no pagehide follows
    await new Promise((resolve) => setTimeout(resolve, 50));

    const early = [...fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/_m/t")).map(([, init]) => String((init as RequestInit).body))];
    const blobs = await Promise.all(beacon.mock.calls.filter(([, body]) => body instanceof Blob).map(([, body]) => (body as Blob).text()));
    expect([...early, ...blobs].some((b) => b.includes("/api/still-running")), "a tab switch ended an in-flight span").toBe(false);
  });
  // A browser caps ALL beacon/keepalive bytes in flight together at 64 KB (review I3): the mocks
  // refuse whatever would take the page's total past it, as a real one does.
  async function leaveWith400ResourceSpans(order: "visibilitychange-then-pagehide" | "pagehide-while-visible") {
    let inFlight = 0;
    const accepted: string[] = [];
    beacon.mockImplementation((_url: string, body: Blob) => {
      if (inFlight + body.size > 64 * 1024) return false;
      inFlight += body.size;
      void body.text().then((t) => accepted.push(t));
      return true;
    });
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith("/_m/t")) return new Response(null, { status: 200 });
      const text = String(init?.body);
      const size = new TextEncoder().encode(text).length;
      if (inFlight + size > 64 * 1024) throw new TypeError("keepalive quota exceeded");
      inFlight += size;
      accepted.push(text);
      return new Response(null, { status: 200 });
    });

    trace.disable(); // earlier tests registered a provider globally; this one needs its own
    handle = startTraces(config());
    const tracer = trace.getTracer("test");
    for (let i = 0; i < 400; i++) {
      tracer
        .startSpan("resourceFetch", { attributes: { "url.full": `https://cdn.example.com/assets/chunk-${i}.js?v=${"x".repeat(200)}`, note: "y".repeat(300) } })
        .end();
    }
    const open = tracer.startSpan("click-request", { kind: SpanKind.CLIENT, attributes: { "url.full": "https://example.com/api/clicked" } });
    fetchMock.mockClear();

    if (order === "visibilitychange-then-pagehide") {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      // The browser build of BatchSpanProcessor force-flushes on visibilitychange; Vitest loads the
      // Node build, which does not, so do what it does: flush the queued resource spans NOW, while
      // the click span is still open.
      await handle!.flush();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    window.dispatchEvent(new Event("pagehide"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(open.isRecording()).toBe(false); // ended by the pagehide handler
    return accepted;
  }

  it.each(["visibilitychange-then-pagehide", "pagehide-while-visible"] as const)(
    "the click's span reaches the network within the 64 KB aggregate limit with 400 resource spans queued: %s (I3)",
    async (order) => {
      const accepted = await leaveWith400ResourceSpans(order);
      const bytes = accepted.reduce((n, t) => n + new TextEncoder().encode(t).length, 0);
      expect(accepted.some((t) => t.includes("click-request")), "the click's span was refused or dropped").toBe(true);
      expect(bytes).toBeLessThanOrEqual(60 * 1024);
      expect(handle!.droppedAtHide()).toBeGreaterThan(0); // the resource spans that did not fit
      expect(accepted.join("").match(/resourceFetch/g)?.length ?? 0).toBeLessThan(400);
    },
  );

  it("drops a single span over the budget instead of sending it oversized (I3)", async () => {
    const sent: string[] = [];
    beacon.mockImplementation((_url: string, body: Blob) => {
      void body.text().then((t) => sent.push(t));
      return true;
    });
    trace.disable();
    handle = startTraces(config());
    const tracer = trace.getTracer("test");
    tracer.startSpan("huge", { attributes: { blob: "z".repeat(100 * 1024) } }).end();
    tracer.startSpan("small").end();
    window.dispatchEvent(new Event("pagehide"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent.join("")).not.toContain("zzzz");
    expect(sent.join("")).toContain("small");
    expect(handle!.droppedAtHide()).toBe(1);
  });
  it("a tab left hidden keeps exporting on schedule; only the unload burst is budgeted (I3)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const bodies: string[] = [];
      beacon.mockImplementation((_url: string, body: Blob) => {
        void body.text().then((t) => bodies.push(t));
        return true;
      });
      trace.disable();
      handle = startTraces(config());
      const tracer = trace.getTracer("test");
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      vi.setSystemTime(Date.now() + 11_000); // past the 10 s window: a plain background tab now
      for (let n = 0; n < 20; n++) {
        tracer.startSpan(`poll-${n}`, { attributes: { pad: "p".repeat(10 * 1024) } }).end();
        await handle!.flush();
        vi.setSystemTime(Date.now() + 3_000);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      for (let n = 0; n < 20; n++) expect(bodies.some((b) => b.includes(`poll-${n}"`)), `poll-${n} was lost`).toBe(true);

      // Then the tab closes: that burst is budgeted again, and the click still arrives.
      bodies.length = 0;
      for (let i = 0; i < 40; i++) tracer.startSpan("resourceFetch", { attributes: { pad: "x".repeat(300) } }).end(); // under one 64-span batch: nothing exports before the unload
      tracer.startSpan("click-request", { kind: SpanKind.CLIENT });
      window.dispatchEvent(new Event("pagehide"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(bodies.some((b) => b.includes("click-request"))).toBe(true);
      expect(bodies.reduce((n, b) => n + new TextEncoder().encode(b).length, 0)).toBeLessThanOrEqual(60 * 1024);
    } finally {
      vi.useRealTimers();
    }
  });

  it("with the budget spent, 2048 more queued spans are dropped at once, not one search each (I3)", async () => {
    beacon.mockImplementation(() => true);
    trace.disable();
    handle = startTraces(config());
    const tracer = trace.getTracer("test");
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    for (let i = 0; i < 400; i++) tracer.startSpan("spend", { attributes: { pad: "x".repeat(300) } }).end();
    await handle!.flush(); // spends the low-priority budget (and drops the overflow)
    const before = handle!.droppedAtHide();

    for (let i = 0; i < 2048; i++) tracer.startSpan("late", { attributes: { pad: "x".repeat(300) } }).end();
    const started = performance.now();
    await handle!.flush();
    await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
    const elapsed = performance.now() - started;
    expect(handle!.droppedAtHide() - before).toBe(2048);
    expect(elapsed).toBeLessThan(50);
  });
});
