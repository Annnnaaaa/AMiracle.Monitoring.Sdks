// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCachedImplementation } from "@sentry/browser-utils";
import { context, trace } from "@opentelemetry/api";
import { StackContextManager } from "@opentelemetry/sdk-trace-web";
import * as Sentry from "@sentry/browser";
import { anonymizeUrl } from "../../src/core/anonymize.js";
import { startErrors, type ErrorsConfig } from "../../src/browser/errors.js";

function config(overrides: Partial<ErrorsConfig> = {}): ErrorsConfig {
  return {
    app: "site",
    env: "prod",
    release: "1.0.0",
    transport: "tunnel",
    tunnel: "/_m",
    anonymize: (url) => anonymizeUrl(url),
    ...overrides,
  };
}

/** Finds the exception envelope among every call made to /_m/e (there is exactly one per
 *  `captureError`, since errors.ts turns off Sentry's own session-tracking integration, but the
 *  lookup is written to tolerate more than one call regardless). */
async function envelopeBodyText(fetchMock: ReturnType<typeof vi.fn>): Promise<string> {
  for (const [url, init] of fetchMock.mock.calls as [string, RequestInit][]) {
    if (url !== "/_m/e") continue;
    const body = init.body as string | Blob;
    const text = typeof body === "string" ? body : await body.text();
    if (text.includes('"exception"')) return text;
  }
  throw new Error("no exception envelope was sent to /_m/e");
}

describe("errors", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    // @sentry/browser's fetch transport resolves "the native fetch" through a sandboxed-iframe
    // probe (@sentry/browser-utils' getNativeImplementation) whenever `window.fetch` doesn't
    // look like a native function -- which happy-dom's iframe sandboxing does not support
    // anyway. Giving the mock a native-looking `toString()` (the exact check the probe itself
    // uses) short-circuits that path, the same way a real browser's own native `fetch` would.
    fetchMock.toString = () => "function fetch() { [native code] }";
    vi.stubGlobal("fetch", fetchMock);
    // @sentry/browser-utils caches whatever "native fetch" it resolved on the FIRST call for
    // the lifetime of the module -- which, within one test file, outlives any single test.
    // Without clearing it, every test after the first would silently keep posting through the
    // previous test's now-stale fetch mock.
    clearCachedImplementation("fetch");
    context.setGlobalContextManager(new StackContextManager().enable());
  });

  afterEach(async () => {
    await Sentry.close(1000).catch(() => undefined);
    context.disable();
    trace.disable();
    vi.unstubAllGlobals();
  });

  it("sends a thrown error's envelope to /_m/e via Sentry's tunnel option", async () => {
    const handle = startErrors(config());

    handle!.captureError(new Error("boom"));
    await Sentry.flush(1000);

    expect(fetchMock.mock.calls.some((call: unknown[]) => call[0] === "/_m/e")).toBe(true);
  });

  it("tags the event with otel.trace_id while a span is active", async () => {
    const handle = startErrors(config());
    const span = trace.getTracer("test").startSpan("test-span");
    const ctx = trace.setSpan(context.active(), span);

    await context.with(ctx, async () => {
      handle!.captureError(new Error("boom"));
      await Sentry.flush(1000);
    });
    span.end();

    const text = await envelopeBodyText(fetchMock);
    expect(text).toContain("otel.trace_id");
    expect(text).toContain(span.spanContext().traceId);
  });

  it("masks an email address in the error message", async () => {
    const handle = startErrors(config());

    handle!.captureError(new Error("contact admin@example.com for help"));
    await Sentry.flush(1000);

    const text = await envelopeBodyText(fetchMock);
    expect(text).not.toContain("admin@example.com");
    expect(text).toContain("****");
  });

  it("anonymizes a breadcrumb's URL", async () => {
    const handle = startErrors(config());

    Sentry.addBreadcrumb({ category: "fetch", message: "GET", data: { url: "/offer/1234567" } });
    handle!.captureError(new Error("boom"));
    await Sentry.flush(1000);

    const text = await envelopeBodyText(fetchMock);
    expect(text).toContain("/offer/:id");
    expect(text).not.toContain("1234567");
  });

  it("keeps the envelope under 256 KB even with 500 large breadcrumbs (Review Focus 3)", async () => {
    const handle = startErrors(config());

    const big = "x".repeat(10_000);
    for (let i = 0; i < 500; i++) {
      Sentry.addBreadcrumb({ category: "log", message: big, data: { note: big } });
    }
    handle!.captureError(new Error("boom"));
    await Sentry.flush(1000);

    const text = await envelopeBodyText(fetchMock);
    expect(new TextEncoder().encode(text).byteLength).toBeLessThan(256 * 1024);
  });

  // Review fix 2: Sentry's default `consoleIntegration` breadcrumb carries the RAW console
  // arguments in `data.arguments` -- an array, not a string -- which used to bypass
  // `scrubBreadcrumb`'s string-only branch entirely (the email leaked, and the array was never
  // capped, so large console logs blew past 256 KB).

  it("does not leak an email logged via console.log into the envelope", async () => {
    const handle = startErrors(config());
    const originalLog = console.log;

    console.log("user", "jane@example.com");
    handle!.captureError(new Error("boom"));
    await Sentry.flush(1000);
    console.log = originalLog; // Sentry's console instrumentation wraps console.log; restore it

    const text = await envelopeBodyText(fetchMock);
    expect(text).not.toContain("jane@example.com");
    expect(text).toContain("****");
  });

  it("keeps the envelope under 256 KB even with 500 console.log calls of a 10 KB string (Review Focus 3)", async () => {
    const handle = startErrors(config());
    const originalLog = console.log;

    const big = "y".repeat(10_000);
    for (let i = 0; i < 500; i++) console.log(big);
    handle!.captureError(new Error("boom"));
    await Sentry.flush(1000);
    console.log = originalLog;

    const text = await envelopeBodyText(fetchMock);
    expect(new TextEncoder().encode(text).byteLength).toBeLessThan(256 * 1024);
  });
});
