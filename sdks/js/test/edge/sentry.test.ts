import { describe, expect, it } from "vitest";
import { resolveSettings } from "../../src/core/settings.js";
import { buildCloudflareSentryOptions, buildVercelEdgeSentryOptions, scrubRequest, SAFE_HEADERS } from "../../src/edge/sentry.js";
import type { ErrorEvent } from "@sentry/core";

function stubSettings(overrides: Parameters<typeof resolveSettings>[1] = {}) {
  return resolveSettings({}, { defaultApp: "test-app", sentryDsn: "http://testkey@127.0.0.1:1/1", ...overrides });
}

describe("edge sentry: options building (inert without configuration)", () => {
  it("no DSN -> buildCloudflareSentryOptions returns undefined (withSentry skips init)", () => {
    const settings = resolveSettings({}, { defaultApp: "test-app" });
    expect(settings.sentryDsn).toBeUndefined();
    expect(buildCloudflareSentryOptions(settings)).toBeUndefined();
    expect(buildVercelEdgeSentryOptions(settings)).toBeUndefined();
  });

  it("with a DSN, options disable Sentry's own data collection and tracing", () => {
    const settings = stubSettings();
    const options = buildCloudflareSentryOptions(settings)!;
    expect(options.dsn).toBe(settings.sentryDsn);
    expect(options.tracesSampleRate).toBe(0);
    expect(options.tracePropagationTargets).toEqual([]);
    expect(options.dataCollection).toMatchObject({ userInfo: false, cookies: false, httpHeaders: false, urlQueryParams: false });

    const vercelOptions = buildVercelEdgeSentryOptions(settings)!;
    expect(vercelOptions.dsn).toBe(settings.sentryDsn);
    expect(vercelOptions.tracesSampleRate).toBe(0);
  });

  it("disabled settings (AMIRACLE_ENABLED=false) produce no options even with a DSN", () => {
    const settings = stubSettings({ enabled: false });
    expect(buildCloudflareSentryOptions(settings)).toBeUndefined();
    expect(buildVercelEdgeSentryOptions(settings)).toBeUndefined();
  });
});

describe("edge sentry: scrubRequest", () => {
  it("drops headers outside the allow-list and masks credential-like query values in the rest", () => {
    const event = {
      request: {
        method: "GET",
        url: "https://app.example/path?token=secretvalue&lang=en",
        query_string: "token=secretvalue&lang=en",
        headers: {
          host: "app.example",
          "user-agent": "test-agent",
          cookie: "session=abc123", // not in SAFE_HEADERS
          "x-api-key": "should-be-dropped", // not in SAFE_HEADERS
        },
      },
    } as unknown as ErrorEvent;

    scrubRequest(event);

    expect(event.request!.headers).toEqual({ host: "app.example", "user-agent": "test-agent" });
    expect(event.request!.url).toContain("****");
    expect(event.request!.url).not.toContain("secretvalue");
    expect(event.request!.cookies).toBeUndefined();
    expect(event.request!.env).toBeUndefined();
  });

  it("the allow-list is load-bearing: a permissive allow-list lets a disallowed header through", () => {
    const event = {
      request: { headers: { cookie: "session=abc123" } },
    } as unknown as ErrorEvent;
    scrubRequest(event, new Set([...SAFE_HEADERS, "cookie"]));
    expect(event.request!.headers!["cookie"]).toBeDefined();
  });

  it("does nothing when there is no request on the event", () => {
    const event = {} as unknown as ErrorEvent;
    expect(() => scrubRequest(event)).not.toThrow();
    expect(event.request).toBeUndefined();
  });
});
