import { describe, expect, it } from "vitest";
import { clientIp } from "../../src/tunnel/ip.js";

// Review Focus 2: a visitor who sends their own X-Forwarded-For must not be able to fake their
// IP for Umami's visitor hash -- the platform's own trusted header always wins.
describe("clientIp", () => {
  it("prefers x-real-ip over a spoofed x-forwarded-for", () => {
    const headers = new Headers({ "x-real-ip": "1.1.1.1", "x-forwarded-for": "9.9.9.9" });
    expect(clientIp(headers)).toBe("1.1.1.1");
  });

  it("prefers cf-connecting-ip over a spoofed x-forwarded-for", () => {
    const headers = new Headers({ "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "9.9.9.9" });
    expect(clientIp(headers)).toBe("1.1.1.1");
  });

  it("falls back to only the first hop of x-forwarded-for", () => {
    const headers = new Headers({ "x-forwarded-for": "2.2.2.2, 3.3.3.3" });
    expect(clientIp(headers)).toBe("2.2.2.2");
  });

  it("returns undefined when no IP header is present", () => {
    expect(clientIp(new Headers())).toBeUndefined();
  });
});
