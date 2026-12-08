// Unit-level test for register()'s own runtime dispatch (src/next/index.ts): NEXT_RUNTIME picks
// exactly one of startMonitoring/startEdgeMonitoring, dynamically, and neither when unset. The
// slower, real end-to-end proof that this actually works under a real Next.js server (and that
// the Node entry's http instrumentation installs before any route module loads) is
// test/next/fixture.test.ts; this file only pins down the dispatch logic itself, fast and without
// a real Next.js process.

import { afterEach, describe, expect, it, vi } from "vitest";

const startMonitoringMock = vi.fn();
const startEdgeMonitoringMock = vi.fn();

vi.mock("../../src/node/index.js", () => ({ startMonitoring: startMonitoringMock }));
vi.mock("../../src/edge/index.js", () => ({ startEdgeMonitoring: startEdgeMonitoringMock }));

describe("register(): NEXT_RUNTIME dispatch", () => {
  afterEach(() => {
    delete process.env["NEXT_RUNTIME"];
    startMonitoringMock.mockClear();
    startEdgeMonitoringMock.mockClear();
  });

  it("NEXT_RUNTIME=nodejs calls startMonitoring and not startEdgeMonitoring", async () => {
    process.env["NEXT_RUNTIME"] = "nodejs";
    const { register } = await import("../../src/next/index.js");
    await register();
    expect(startMonitoringMock).toHaveBeenCalledTimes(1);
    expect(startEdgeMonitoringMock).not.toHaveBeenCalled();
  });

  it("NEXT_RUNTIME=edge calls startEdgeMonitoring(process.env) and not startMonitoring", async () => {
    process.env["NEXT_RUNTIME"] = "edge";
    const { register } = await import("../../src/next/index.js");
    await register();
    expect(startEdgeMonitoringMock).toHaveBeenCalledTimes(1);
    expect(startEdgeMonitoringMock).toHaveBeenCalledWith(process.env);
    expect(startMonitoringMock).not.toHaveBeenCalled();
  });

  it("no NEXT_RUNTIME (not running under Next.js) calls neither, and does not throw", async () => {
    delete process.env["NEXT_RUNTIME"];
    const { register } = await import("../../src/next/index.js");
    await expect(register()).resolves.toBeUndefined();
    expect(startMonitoringMock).not.toHaveBeenCalled();
    expect(startEdgeMonitoringMock).not.toHaveBeenCalled();
  });
});
