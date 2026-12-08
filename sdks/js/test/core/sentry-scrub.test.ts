import type { Breadcrumb, ErrorEvent } from "@sentry/core";
import { describe, expect, it } from "vitest";
import { scrubBreadcrumb, scrubEvent } from "../../src/core/sentry-scrub.js";
import type { Settings } from "../../src/core/settings.js";

// Found by the Next.js conformance sample: Next.js logs the error it caught to the console, and
// Sentry's console breadcrumb carried the error object with its properties, one level down in
// data.arguments, where only the top level was scrubbed.
describe("breadcrumb and event data are scrubbed at every depth", () => {
  const error = { message: "conformance failure", password: "data-pw-0007", inner: { apiKey: "key-0006", note: "mail ann@example.com" } };

  it("drops credential-named keys and scrubs text inside nested arrays and objects", () => {
    const crumb = scrubBreadcrumb({ category: "console", message: "⨯ Error", data: { arguments: ["⨯", error], logger: "console" } } as Breadcrumb);
    const text = JSON.stringify(crumb);
    expect(text).not.toContain("data-pw-0007");
    expect(text).not.toContain("key-0006");
    expect(text).not.toContain("ann@example.com");
    expect(text).toContain("conformance failure");
    expect(text).toContain('"logger":"console"');
  });

  it("does the same for an event's extra data", () => {
    const settings = { app: "a", env: "e", release: "r" } as Settings;
    const event = scrubEvent({ extra: { error } } as unknown as ErrorEvent, settings, new Set(), undefined, undefined);
    const text = JSON.stringify(event);
    expect(text).not.toContain("data-pw-0007");
    expect(text).not.toContain("key-0006");
  });

  it("keeps an Error's message and stack (not enumerable), scrubbed, and drops its credential properties", () => {
    const err = Object.assign(new Error("failed for ann@example.com"), { password: "err-pw-0009" });
    const text = JSON.stringify(scrubBreadcrumb({ data: { arguments: [err] } } as Breadcrumb));
    expect(text).toContain("failed for");
    expect(text).not.toContain("ann@example.com");
    expect(text).not.toContain("err-pw-0009");
    expect(text).toContain('"name":"Error"');
  });

  it("stops at a bounded depth instead of walking a cycle", () => {
    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic["self"] = cyclic;
    expect(() => scrubBreadcrumb({ data: { arguments: [cyclic] } } as Breadcrumb)).not.toThrow();
  });

  it("replaces binary values with a placeholder, never iterating them (C1)", () => {
    const text = JSON.stringify(
      scrubBreadcrumb({ data: { arguments: [Buffer.alloc(1_000_000), new Uint8Array(10), new ArrayBuffer(4)] } } as Breadcrumb),
    );
    expect(text).toContain("[binary 1000000 bytes]");
    expect(text).toContain("[binary 10 bytes]");
    expect(text).toContain("[binary 4 bytes]");
  });

  it("caps array items, object keys and top-level data keys (C1)", () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) wide["k" + i] = i;
    const data: Record<string, unknown> = { arr: Array.from({ length: 1000 }, (_, i) => i), obj: wide };
    for (let i = 0; i < 100; i++) data["top" + i] = i;
    const crumb = scrubBreadcrumb({ data } as Breadcrumb);
    expect(Object.keys(crumb.data!).length).toBeLessThanOrEqual(20);
    expect((crumb.data!["arr"] as unknown[]).length).toBe(5);
    expect(Object.keys(crumb.data!["obj"] as object).length).toBe(10);
  });

  it("still masks credential keys and emails at every kept depth (C1)", () => {
    const crumb = scrubBreadcrumb({ data: { arguments: [{ a: { b: { password: "pw-deep-1", mail: "ann@example.com" } } }] } } as Breadcrumb);
    const text = JSON.stringify(crumb);
    expect(text).not.toContain("pw-deep-1");
    expect(text).not.toContain("ann@example.com");
  });

  it("masks a credential key and an email at the DEEPEST kept object level, and truncates below it (C1)", () => {
    // arguments[0] is depth 1, .x depth 2: the deepest object whose entries are kept.
    const deepest = { password: "pw-deepest-1", note: "mail ann@example.com here", below: { password: "pw-below-1" } };
    const text = JSON.stringify(scrubBreadcrumb({ data: { arguments: [{ x: deepest }] } } as Breadcrumb));
    expect(text).not.toContain("pw-deepest-1");
    expect(text).not.toContain("ann@example.com");
    expect(text).toContain("mail ");
    expect(text).not.toContain("pw-below-1");
    expect(text).toContain("[truncated]");
  });
});
