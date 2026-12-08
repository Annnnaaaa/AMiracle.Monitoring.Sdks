import { describe, expect, it } from "vitest";
import { isSensitiveName, maskTemplate, scrubText } from "../../src/core/scrub.js";

describe("scrubText", () => {
  it("masks a bearer token", () => {
    expect(scrubText("Authorization: Bearer abc123.def-456_ghi")).not.toContain("abc123");
    expect(scrubText("Authorization: Bearer abc123.def-456_ghi")).toContain("****");
  });

  it("masks a JWT", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const result = scrubText(`token: ${jwt}`);
    expect(result).not.toContain(jwt);
    expect(result).toContain("****");
  });

  it("fully masks a long bearer token, leaving no tail of the original", () => {
    const token = "a".repeat(3000);
    const result = scrubText(`Authorization: Bearer ${token}`);

    expect(result).not.toContain(token);
    expect(result).not.toContain("a".repeat(50)); // no partial run of the token survives either
    expect(result).toBe("Authorization: ****");
  });

  it("fully masks a JWT with a long payload segment, leaving no tail of the original", () => {
    const payload = "p".repeat(5000);
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
    const result = scrubText(`token: ${jwt}`);

    expect(result).not.toContain(payload);
    expect(result).not.toContain("p".repeat(50));
    expect(result).toBe("token: ****");
  });

  it("masks an email address", () => {
    expect(scrubText("contact carol@example.com")).toBe("contact ****");
  });

  it.each([
    "4111 1111 1111 1111",
    "5500-0000-0000-0004",
    "6011000000000004",
  ])("masks a card number (%s)", (card) => {
    expect(scrubText(`card ${card}`)).toBe("card ****");
  });

  it("masks an Amex card number", () => {
    expect(scrubText("amex 3400 000000 00009")).toBe("amex ****");
  });

  it("masks an ingest key", () => {
    const key = "amk_srv_" + "a".repeat(24);
    expect(scrubText(`key=${key}`)).not.toContain(key);
  });

  it("masks a query-string assignment but keeps the rest", () => {
    expect(scrubText("password=x&page=3")).toBe("password=****&page=3");
  });

  it("masks a sensitive JSON value", () => {
    expect(scrubText('{"accessToken":"x"}')).toBe('{"accessToken":"****"}');
  });

  it("masks a rendered 'Name = value' assignment", () => {
    expect(scrubText("Password = x")).toBe("Password = ****");
  });

  it("scrubs a megabyte of input in under a second", () => {
    const inputs = [
      "token".repeat(200_000),
      "?tokenx".repeat(150_000),
    ];
    const start = performance.now();
    for (const input of inputs) scrubText(input);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(1000);
  });

  it("caps input at 16 KB before scrubbing", () => {
    const huge = "a".repeat(20 * 1024) + " carol@example.com";
    const result = scrubText(huge);
    expect(result.length).toBeLessThan(huge.length);
  });
});

describe("isSensitiveName", () => {
  it.each(["UserPassword", "api_key", "AccessToken", "auth.token"])("%s is sensitive", (name) => {
    expect(isSensitiveName(name)).toBe(true);
  });

  it.each(["input_tokens", "PromptTokenCount", "author"])("%s is not sensitive", (name) => {
    expect(isSensitiveName(name)).toBe(false);
  });
});

describe("maskTemplate", () => {
  it("masks the values of credential-named placeholders, by position", () => {
    const { text, secrets } = maskTemplate("Login {UserPassword} by {User}", "Login s3cret by bob");

    expect(text).toBe("Login **** by bob");
    expect(secrets).toEqual(["s3cret"]);
  });
});
