// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { anonymizeUrl } from "../../src/core/anonymize.js";
import { resetNavigationStateForTests, startNavigationTracking } from "../../src/browser/navigation.js";

function anonymize(url: string): string {
  return anonymizeUrl(url);
}

describe("navigation (Review Focus 5)", () => {
  afterEach(() => {
    resetNavigationStateForTests();
    window.history.pushState(null, "", "/");
  });

  it("history.pushState to two different numeric-id paths that anonymize the same fires only one page view", () => {
    window.history.pushState(null, "", "/");
    const views: string[] = [];
    startNavigationTracking(anonymize, (url) => views.push(url));
    views.length = 0; // drop the initial page view for "/"; count only what the two pushStates below add

    window.history.pushState(null, "", "/offer/1234567");
    window.history.pushState(null, "", "/offer/7654321");

    expect(views).toHaveLength(1);
    expect(views[0]).toBe("/offer/:id");
  });

  it("a hash-only change fires no page view", () => {
    window.history.pushState(null, "", "/offer/1234567");
    const views: string[] = [];
    startNavigationTracking(anonymize, (url) => views.push(url));
    views.length = 0;

    window.history.pushState(null, "", "/offer/1234567#section-2");

    expect(views).toHaveLength(0);
  });

  it("a query-only change fires no page view", () => {
    window.history.pushState(null, "", "/offer/1234567");
    const views: string[] = [];
    startNavigationTracking(anonymize, (url) => views.push(url));
    views.length = 0;

    window.history.pushState(null, "", "/offer/1234567?ref=newsletter");

    expect(views).toHaveLength(0);
  });

  it("a different path fires one page view", () => {
    window.history.pushState(null, "", "/offer/1234567");
    const views: string[] = [];
    startNavigationTracking(anonymize, (url) => views.push(url));
    views.length = 0;

    window.history.pushState(null, "", "/pricing");

    expect(views).toHaveLength(1);
    expect(views[0]).toBe("/pricing");
  });

  it("is idempotent: starting twice does not install a second pair of listeners", () => {
    window.history.pushState(null, "", "/");
    const views: string[] = [];
    startNavigationTracking(anonymize, (url) => views.push(url));
    startNavigationTracking(anonymize, (url) => views.push(url)); // second start, same page: no-op (same route)
    views.length = 0;

    window.history.pushState(null, "", "/pricing");

    // If pushState had been wrapped twice, this would push twice (once per wrapped layer).
    expect(views).toHaveLength(1);
  });
});
