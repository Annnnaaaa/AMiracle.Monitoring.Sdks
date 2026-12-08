// A separate file from adapters.test.ts on purpose: vi.mock("next/server.js", ...) below applies
// for this whole module, and it should not change how the other Next.js adapter tests exercise
// the real (unmocked) next/server -> after() -> throws-outside-request-scope -> detached fallback
// path. Vitest gives each test file its own module graph, so this mock cannot leak there.
import { describe, expect, it, vi } from "vitest";
import { resolveSettings } from "../../src/core/settings.js";

const afterMock = vi.fn((callback: () => unknown) => {
  void callback();
});

vi.mock("next/server.js", () => ({ after: afterMock }));

describe("next.ts: hands the background forward to Next's after() when it is available", () => {
  it("calls after() with a function returning the (already-started) forward promise, instead of running detached", async () => {
    const { POST } = await import("../../src/tunnel/next.js");

    const settings = resolveSettings(
      {},
      { defaultApp: "test-app", ingestEndpoint: new URL("http://127.0.0.1:1"), ingestKey: "amk_srv_" + "a".repeat(24) },
    );
    let fetchStarted = false;
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => {
      fetchStarted = true;
      return new Response(null, { status: 200 });
    });

    const request = new Request("https://app.example/_m/t", {
      method: "POST",
      headers: { origin: "https://app.example" },
      body: new Uint8Array([1]),
    });

    const response = await POST(request, { params: Promise.resolve({ kind: "t" }) }, { settings, fetchImpl: fetchImpl as unknown as typeof fetch });

    expect(response.status).toBe(204);
    expect(afterMock).toHaveBeenCalledTimes(1);
    expect(typeof afterMock.mock.calls[0]![0]).toBe("function");
    // after()'s callback, once invoked (the mock above calls it immediately), returns the
    // forward promise -- so the forward actually ran through the path handed to after(), not a
    // separately-detached one.
    expect(fetchStarted).toBe(true);
  });
});
