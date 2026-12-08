import { describe, expect, it } from "vitest";
import { DEFAULT_RATE_PER_MINUTE, isRateLimited, isSameOrigin, MAX_RATE_LIMIT_ENTRIES, RateLimiter } from "../../src/tunnel/guards.js";

const APP_ORIGIN = "https://app.example";

function requestWith(headers: Record<string, string>): Request {
  return new Request(`${APP_ORIGIN}/_m/t`, { method: "POST", headers });
}

describe("isSameOrigin", () => {
  it("rejects a cross-site Origin", () => {
    expect(isSameOrigin(requestWith({ origin: "https://evil.example" }))).toBe(false);
  });

  it("rejects Sec-Fetch-Site: cross-site even with no Origin header", () => {
    expect(isSameOrigin(requestWith({ "sec-fetch-site": "cross-site" }))).toBe(false);
  });

  it("rejects Sec-Fetch-Site: cross-site even when Origin matches", () => {
    expect(isSameOrigin(requestWith({ origin: APP_ORIGIN, "sec-fetch-site": "cross-site" }))).toBe(false);
  });

  it("accepts a matching Origin", () => {
    expect(isSameOrigin(requestWith({ origin: APP_ORIGIN }))).toBe(true);
  });

  it("accepts Sec-Fetch-Site: same-origin", () => {
    expect(isSameOrigin(requestWith({ "sec-fetch-site": "same-origin" }))).toBe(true);
  });

  it("rejects a request with neither header (fail closed)", () => {
    expect(isSameOrigin(requestWith({}))).toBe(false);
  });
});

describe("isRateLimited", () => {
  it("allows up to the limit and drops the next request in the same window, independently per key", () => {
    const limiter = new RateLimiter();
    const now = Date.now();

    for (let i = 0; i < 3; i++) {
      expect(isRateLimited("1.2.3.4", 3, limiter)).toBe(false);
    }
    expect(isRateLimited("1.2.3.4", 3, limiter)).toBe(true);

    // A different key is unaffected by the first key's count.
    expect(isRateLimited("5.6.7.8", 3, limiter)).toBe(false);
    void now;
  });

  it("resets after the window elapses", () => {
    const limiter = new RateLimiter();
    const t0 = 1_000_000;
    expect(limiter.isLimited("1.2.3.4", 1, t0)).toBe(false);
    expect(limiter.isLimited("1.2.3.4", 1, t0 + 1000)).toBe(true);
    expect(limiter.isLimited("1.2.3.4", 1, t0 + 60_001)).toBe(false);
  });

  // The rate-limit key is a visitor IP (client-writable end to end for an adapter that does not
  // lock it down), so an attacker cycling through distinct IPs/headers must not be able to grow
  // this map without bound.
  it("stays within MAX_RATE_LIMIT_ENTRIES for 20,000 distinct IPs, and still limits a repeated IP", () => {
    const limiter = new RateLimiter();
    const now = Date.now();

    for (let i = 0; i < 20_000; i++) {
      limiter.isLimited(`203.0.113.${i}`, DEFAULT_RATE_PER_MINUTE, now);
    }
    expect(limiter.size).toBeLessThanOrEqual(MAX_RATE_LIMIT_ENTRIES);
    expect(limiter.size).toBeGreaterThan(0);

    // A key that keeps making requests in the same window is still limited after the cap, same
    // as before the map filled up.
    const repeated = "198.51.100.7";
    let limited = false;
    for (let i = 0; i < DEFAULT_RATE_PER_MINUTE + 1; i++) {
      limited = limiter.isLimited(repeated, DEFAULT_RATE_PER_MINUTE, now);
    }
    expect(limited).toBe(true);
  });
});
