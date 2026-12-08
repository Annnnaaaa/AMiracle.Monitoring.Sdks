import { describe, expect, it } from "vitest";
import { anonymizeUrl } from "../../src/core/anonymize.js";

describe("anonymizeUrl", () => {
  it("replaces a UUID path segment with :id", () => {
    expect(anonymizeUrl("/offer/0b9e1b1a-2b3c-4d5e-6f7a-8b9c0d1e2f3a/edit")).toBe("/offer/:id/edit");
  });

  it("replaces a 6+ digit numeric path segment with :id", () => {
    expect(anonymizeUrl("/u/1234567")).toBe("/u/:id");
  });

  it("keeps a numeric path segment of 5 digits or fewer", () => {
    expect(anonymizeUrl("/page/42")).toBe("/page/42");
  });

  it("drops every query value except the allow-list (default lang)", () => {
    expect(anonymizeUrl("/x?lang=hy&email=a@b.c&token=x")).toBe("/x?lang=hy");
  });

  it("keeps the hash", () => {
    expect(anonymizeUrl("/x#section")).toBe("/x#section");
  });

  it("applies an extra rule after the built-in ones", () => {
    const result = anonymizeUrl("/orders/1234567/items", { extra: (url) => url.replace("/items", "/:sub") });
    expect(result).toBe("/orders/:id/:sub");
  });

  it("respects a custom allow-list", () => {
    expect(anonymizeUrl("/x?lang=hy&ref=abc", { allowQuery: ["ref"] })).toBe("/x?ref=abc");
  });

  it("keeps scheme and host for an absolute URL", () => {
    expect(anonymizeUrl("https://example.com/offer/1234567?token=x")).toBe("https://example.com/offer/:id");
  });
});
