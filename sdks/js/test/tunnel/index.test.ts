import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSettings, type Settings } from "../../src/core/settings.js";
import { DEFAULT_RATE_PER_MINUTE, handleTunnel } from "../../src/tunnel/index.js";
import { startReceiver, type Receiver } from "../support/otlp-receiver.js";

const APP_ORIGIN = "https://app.example";

let receiver: Receiver | undefined;

afterEach(async () => {
  await receiver?.stop();
  receiver = undefined;
});

function ingestKey(suffix = "a"): string {
  return "amk_srv_" + suffix.repeat(24).slice(0, 24);
}

function buildSettings(r: Receiver, overrides: Partial<Settings> = {}): Settings {
  const port = Number(new URL(r.url).port);
  return resolveSettings(
    {},
    {
      defaultApp: "test-app",
      ingestEndpoint: new URL(r.url),
      ingestKey: ingestKey(),
      sentryDsn: `http://testkey@127.0.0.1:${port}/1`,
      umamiUrl: new URL(r.url),
      umamiWebsiteId: "this-apps-website-id",
      ...overrides,
    },
  );
}

function sameOriginRequest(kind: string, body: BodyInit | undefined, headers: Record<string, string> = {}): Request {
  return new Request(`${APP_ORIGIN}/_m/${kind}`, {
    method: "POST",
    headers: { origin: APP_ORIGIN, "content-type": "application/x-protobuf", ...headers },
    body,
  });
}

describe("handleTunnel: per-kind forwarding", () => {
  it("forwards 't' to {ingestEndpoint}/v1/traces with the server's bearer key", async () => {
    receiver = await startReceiver();
    const settings = buildSettings(receiver);
    const body = new Uint8Array([1, 2, 3]);

    const response = await handleTunnel(sameOriginRequest("t", body), "t", { settings });
    expect(response.status).toBe(204);
    expect(await response.arrayBuffer()).toEqual(new ArrayBuffer(0));

    const [req] = await receiver.waitFor((rs) => rs.length > 0);
    expect(req!.path).toBe("/v1/traces");
    expect(req!.authorization).toBe(`Bearer ${ingestKey()}`);
    expect(Buffer.from(req!.body)).toEqual(Buffer.from(body));
  });

  it("forwards 'l' to {ingestEndpoint}/v1/logs with the server's bearer key", async () => {
    receiver = await startReceiver();
    const settings = buildSettings(receiver);

    const response = await handleTunnel(sameOriginRequest("l", new Uint8Array([9])), "l", { settings });
    expect(response.status).toBe(204);

    const [req] = await receiver.waitFor((rs) => rs.length > 0);
    expect(req!.path).toBe("/v1/logs");
    expect(req!.authorization).toBe(`Bearer ${ingestKey()}`);
  });

  it("forwards 'e' to this app's own GlitchTip envelope URL and rewrites the header's dsn", async () => {
    receiver = await startReceiver();
    const settings = buildSettings(receiver);
    const port = Number(new URL(receiver.url).port);

    // The envelope header names a DIFFERENT DSN/project -- a visitor's own SDK fills this in,
    // and it must never steer where the tunnel forwards to.
    const attackerDsn = `http://attackerkey@attacker.example:1/999`;
    const envelope = `${JSON.stringify({ dsn: attackerDsn, event_id: "abc" })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify({ message: "hi" })}\n`;

    const response = await handleTunnel(
      sameOriginRequest("e", envelope, { "content-type": "application/x-sentry-envelope" }),
      "e",
      { settings },
    );
    expect(response.status).toBe(204);

    const [req] = await receiver.waitFor((rs) => rs.length > 0);
    expect(req!.path).toBe(`/api/1/envelope/`);
    expect(req!.headers["x-sentry-auth"]).toContain("sentry_key=testkey");

    const forwardedHeaderLine = req!.body.toString("utf8").split("\n")[0]!;
    const forwardedHeader = JSON.parse(forwardedHeaderLine) as { dsn?: string };
    expect(forwardedHeader.dsn).toBe(`http://testkey@127.0.0.1:${port}/1`);
    expect(forwardedHeader.dsn).not.toContain("attacker");
  });

  it("forwards 'a' to {umamiUrl}/api/send with this app's website ID, overwriting another website", async () => {
    receiver = await startReceiver();
    const settings = buildSettings(receiver);

    const visitorBody = JSON.stringify({ type: "event", payload: { website: "not-this-app", url: "/offer" } });
    const response = await handleTunnel(
      sameOriginRequest("a", visitorBody, { "content-type": "application/json" }),
      "a",
      { settings },
    );
    expect(response.status).toBe(204);

    const [req] = await receiver.waitFor((rs) => rs.length > 0);
    expect(req!.path).toBe("/api/send");
    const sent = JSON.parse(req!.body.toString("utf8")) as { payload: { website: string; url: string } };
    expect(sent.payload.website).toBe("this-apps-website-id");
    expect(sent.payload.url).toBe("/offer");
  });

  it("the Umami payload carries the visitor's ip and userAgent, set by the server", async () => {
    receiver = await startReceiver();
    const settings = buildSettings(receiver);

    const visitorBody = JSON.stringify({ type: "event", payload: {} });
    const response = await handleTunnel(
      sameOriginRequest("a", visitorBody, {
        "content-type": "application/json",
        "x-real-ip": "203.0.113.9",
        "user-agent": "TestAgent/1.0",
      }),
      "a",
      { settings },
    );
    expect(response.status).toBe(204);

    const [req] = await receiver.waitFor((rs) => rs.length > 0);
    const sent = JSON.parse(req!.body.toString("utf8")) as { payload: { ip: string; userAgent: string } };
    expect(sent.payload.ip).toBe("203.0.113.9");
    expect(sent.payload.userAgent).toBe("TestAgent/1.0");
  });
});

describe("handleTunnel: never harms the page", () => {
  it("answers 204 before the forward completes, and waitUntil receives that (never-rejecting) promise", async () => {
    receiver = await startReceiver();
    const settings = buildSettings(receiver);

    let releaseFetch: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let fetchStarted = false;
    const fetchImpl = vi.fn(async (..._args: unknown[]) => {
      fetchStarted = true;
      await gate;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    let captured: Promise<unknown> | undefined;
    const response = await handleTunnel(sameOriginRequest("t", new Uint8Array([1])), "t", {
      settings,
      fetchImpl,
      waitUntil: (p) => {
        captured = p;
      },
    });

    expect(response.status).toBe(204);
    expect(fetchStarted).toBe(true); // the forward had already started...
    expect(captured).toBeDefined(); // ...and waitUntil got the promise...
    releaseFetch();
    await expect(captured).resolves.toBeUndefined(); // ...which completes only now, and never rejects.
  });

  it("a cross-site Origin is rejected with 403 and nothing is forwarded", async () => {
    receiver = await startReceiver();
    const settings = buildSettings(receiver);

    const response = await handleTunnel(
      new Request(`${APP_ORIGIN}/_m/t`, { method: "POST", headers: { origin: "https://evil.example" }, body: new Uint8Array([1]) }),
      "t",
      { settings },
    );

    expect(response.status).toBe(403);
    await new Promise((r) => setTimeout(r, 50));
    expect(receiver.requests).toHaveLength(0);
  });

  it("Sec-Fetch-Site: cross-site is rejected with 403", async () => {
    receiver = await startReceiver();
    const settings = buildSettings(receiver);

    const response = await handleTunnel(
      new Request(`${APP_ORIGIN}/_m/t`, {
        method: "POST",
        headers: { origin: APP_ORIGIN, "sec-fetch-site": "cross-site" },
        body: new Uint8Array([1]),
      }),
      "t",
      { settings },
    );

    expect(response.status).toBe(403);
    await new Promise((r) => setTimeout(r, 50));
    expect(receiver.requests).toHaveLength(0);
  });

  it("a 300 KB body is dropped with 204, and nothing is forwarded (Review Focus 3)", async () => {
    receiver = await startReceiver();
    const settings = buildSettings(receiver);
    const oversized = new Uint8Array(300 * 1024);

    const response = await handleTunnel(sameOriginRequest("t", oversized), "t", { settings });

    expect(response.status).toBe(204);
    await new Promise((r) => setTimeout(r, 50));
    expect(receiver.requests).toHaveLength(0);
  });

  it("the 31st request in a minute from one IP is dropped (204); another IP is unaffected", async () => {
    const settings = resolveSettings(
      {},
      {
        defaultApp: "test-app",
        ingestEndpoint: new URL("http://127.0.0.1:1"),
        ingestKey: ingestKey(),
      },
    );
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch;

    const busyIp = "198.51.100.42";
    for (let i = 0; i < DEFAULT_RATE_PER_MINUTE; i++) {
      const response = await handleTunnel(sameOriginRequest("t", new Uint8Array([1]), { "x-real-ip": busyIp }), "t", {
        settings,
        fetchImpl,
      });
      expect(response.status).toBe(204);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(DEFAULT_RATE_PER_MINUTE);

    const droppedResponse = await handleTunnel(sameOriginRequest("t", new Uint8Array([1]), { "x-real-ip": busyIp }), "t", {
      settings,
      fetchImpl,
    });
    expect(droppedResponse.status).toBe(204);
    expect(fetchImpl).toHaveBeenCalledTimes(DEFAULT_RATE_PER_MINUTE); // the 31st did not forward

    const otherIp = "198.51.100.43";
    const unaffectedResponse = await handleTunnel(sameOriginRequest("t", new Uint8Array([1]), { "x-real-ip": otherIp }), "t", {
      settings,
      fetchImpl,
    });
    expect(unaffectedResponse.status).toBe(204);
    expect(fetchImpl).toHaveBeenCalledTimes(DEFAULT_RATE_PER_MINUTE + 1);
  });

  it("no server key means 204 and nothing forwarded", async () => {
    receiver = await startReceiver();
    const settings = buildSettings(receiver, { ingestKey: undefined });

    const response = await handleTunnel(sameOriginRequest("t", new Uint8Array([1])), "t", { settings });

    expect(response.status).toBe(204);
    await new Promise((r) => setTimeout(r, 50));
    expect(receiver.requests).toHaveLength(0);
  });

  it("a backend that answers 500 still answers 204 to the visitor, and throws no exception", async () => {
    const settings = resolveSettings(
      {},
      { defaultApp: "test-app", ingestEndpoint: new URL("http://127.0.0.1:1"), ingestKey: ingestKey() },
    );
    const fetchImpl = vi.fn(async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    let captured: Promise<unknown> | undefined;

    const response = await handleTunnel(sameOriginRequest("t", new Uint8Array([1])), "t", {
      settings,
      fetchImpl,
      waitUntil: (p) => {
        captured = p;
      },
    });

    expect(response.status).toBe(204);
    await expect(captured).resolves.toBeUndefined();
  });

  it("a backend that never responds (times out) still answers 204, and the background forward never throws", async () => {
    const settings = resolveSettings(
      {},
      { defaultApp: "test-app", ingestEndpoint: new URL("http://127.0.0.1:1"), ingestKey: ingestKey(), exportTimeoutMs: 150 },
    );
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }) as unknown as typeof fetch;
    let captured: Promise<unknown> | undefined;

    const response = await handleTunnel(sameOriginRequest("t", new Uint8Array([1])), "t", {
      settings,
      fetchImpl,
      waitUntil: (p) => {
        captured = p;
      },
    });

    expect(response.status).toBe(204);
    await expect(captured).resolves.toBeUndefined();
  });

  it("an unknown kind answers 404", async () => {
    const response = await handleTunnel(sameOriginRequest("x", new Uint8Array([1])), "x", {});
    expect(response.status).toBe(404);
  });

  it("AMIRACLE_ENABLED=false answers 204 and forwards nothing", async () => {
    receiver = await startReceiver();
    const settings = buildSettings(receiver, { enabled: false });

    const response = await handleTunnel(
      sameOriginRequest("t", new Uint8Array([1]), { "x-real-ip": "198.51.100.60" }),
      "t",
      { settings },
    );

    expect(response.status).toBe(204);
    await new Promise((r) => setTimeout(r, 50));
    expect(receiver.requests).toHaveLength(0);
  });
});

describe("handleTunnel: Umami never trusts the visitor's own identity claims", () => {
  it("overwrites a visitor-supplied ip/userAgent/browser/os/device with the server's own values", async () => {
    receiver = await startReceiver();
    const settings = buildSettings(receiver);

    const visitorBody = JSON.stringify({
      type: "event",
      payload: {
        ip: "6.6.6.6",
        userAgent: "FakeAgent/9.9",
        browser: "fakebrowser",
        os: "fakeos",
        device: "fakedevice",
      },
    });
    const response = await handleTunnel(
      sameOriginRequest("a", visitorBody, {
        "content-type": "application/json",
        "x-real-ip": "198.51.100.61",
        "user-agent": "RealAgent/1.0",
      }),
      "a",
      { settings },
    );
    expect(response.status).toBe(204);

    const [req] = await receiver.waitFor((rs) => rs.length > 0);
    const sent = JSON.parse(req!.body.toString("utf8")) as {
      payload: { ip?: string; userAgent?: string; browser?: string; os?: string; device?: string };
    };
    expect(sent.payload.ip).toBe("198.51.100.61");
    expect(sent.payload.userAgent).toBe("RealAgent/1.0");
    // The server has no opinion on browser/os/device; they are dropped outright, not kept from
    // the visitor's own claim.
    expect(sent.payload.browser).toBeUndefined();
    expect(sent.payload.os).toBeUndefined();
    expect(sent.payload.device).toBeUndefined();
  });

  it("without a server-resolved IP, deletes the visitor's own ip claim instead of falling back to it", async () => {
    receiver = await startReceiver();
    const settings = buildSettings(receiver);

    const visitorBody = JSON.stringify({ type: "event", payload: { ip: "6.6.6.6" } });
    // No x-real-ip/cf-connecting-ip/x-forwarded-for header at all -- clientIp(headers) resolves
    // to undefined, so the server has no ip of its own to use.
    const response = await handleTunnel(sameOriginRequest("a", visitorBody, { "content-type": "application/json" }), "a", {
      settings,
    });
    expect(response.status).toBe(204);

    const [req] = await receiver.waitFor((rs) => rs.length > 0);
    const sent = JSON.parse(req!.body.toString("utf8")) as { payload: { ip?: string } };
    expect(sent.payload.ip).toBeUndefined();
  });
});
