import { afterEach, describe, expect, it } from "vitest";
import { flushAfter, startMonitoring, type MonitoringHandle } from "../../src/node/index.js";

let handle: MonitoringHandle | undefined;

afterEach(async () => {
  await handle?.shutdown();
  handle = undefined;
});

// 203.0.113.0/24 (TEST-NET-3, RFC 5737) is reserved for documentation: nothing answers there,
// so a connection attempt hangs until the exporter's own timeout gives up on it -- a black hole
// without needing a real dead server to manage.
const BLACK_HOLE_ENDPOINT = "http://203.0.113.1:4318";

function ingestKey(suffix: string): string {
  return "amk_srv_" + suffix.repeat(24).slice(0, 24);
}

describe("startMonitoring (Node): bounded flush and shutdown", () => {
  it("flushAfter against a dead endpoint returns within exportTimeoutMs + 500ms", async () => {
    const exportTimeoutMs = 300;
    handle = startMonitoring({
      ingestEndpoint: new URL(BLACK_HOLE_ENDPOINT),
      ingestKey: ingestKey("h"),
      exportTimeoutMs,
    });

    const started = Date.now();
    const result = await flushAfter(Promise.resolve(42));
    const elapsed = Date.now() - started;

    expect(result).toBe(42);
    expect(elapsed).toBeLessThanOrEqual(exportTimeoutMs + 500);
  }, 10_000);

  it("shutdown against a black-holed endpoint finishes in under 9s with default settings", async () => {
    handle = startMonitoring({ ingestEndpoint: new URL(BLACK_HOLE_ENDPOINT), ingestKey: ingestKey("i") });

    const started = Date.now();
    await handle.shutdown();
    const elapsed = Date.now() - started;
    handle = undefined; // already shut down; afterEach must not shut it down again

    expect(elapsed).toBeLessThan(9000);
  }, 15_000);
});
