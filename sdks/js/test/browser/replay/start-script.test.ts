// @vitest-environment happy-dom
// The script-tag build (no recorder: has-recorder.ts resolves to has-recorder-none.ts there): a page
// that only the recorder would have used asks for no visit token; heatmaps still get one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetNavigationStateForTests } from "../../../src/browser/navigation.js";

vi.mock("../../../src/browser/replay/has-recorder.js", () => import("../../../src/browser/replay/has-recorder-none.js"));
vi.mock("../../../src/browser/replay/recorder.js", () => import("../../../src/browser/replay/recorder-none.js"));

import { initMonitoring, resetMonitoringStateForTests } from "../../../src/browser/index.js";
import { resetHeatmapsForTests } from "../../../src/browser/replay/heatmaps.js";
import { resetPaceForTests } from "../../../src/browser/replay/pace.js";
import { resetReplayForTests } from "../../../src/browser/replay/start.js";

const REPLAY = { mode: "errors", share: 1, beforeErrorMs: 60000, afterErrorMs: 30000, maxLengthMs: 900000, hide: [] };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe("replay decision in the script-tag build", () => {
  let config: unknown;
  let fetchMock: ReturnType<typeof vi.fn>;
  const asked = (suffix: string) => fetchMock.mock.calls.map((c: unknown[]) => String(c[0])).filter((u) => u.endsWith(suffix));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

  beforeEach(() => {
    resetMonitoringStateForTests();
    resetNavigationStateForTests();
    resetReplayForTests();
    resetPaceForTests();
    fetchMock = vi.fn((url: string) =>
      Promise.resolve(url === "/_m/c" ? json(config) : url === "/_m/v" ? json({ cache: "tok-1" }) : new Response(null, { status: 204 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(window.navigator, "doNotTrack", { value: undefined, configurable: true });
  });
  afterEach(() => {
    resetHeatmapsForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const init = () => initMonitoring({ app: "site", errors: false, vitals: false });

  it("replay picked but no recorder and no heatmaps: no token request (ruling R-h)", async () => {
    config = { replay: REPLAY, heatmaps: { enabled: false } };
    init();
    await vi.waitFor(() => expect(asked("/_m/c")).toHaveLength(1));
    await settle();
    expect(asked("/_m/v")).toHaveLength(0);
  });

  it("heatmaps picked: the token is still requested", async () => {
    config = { replay: REPLAY, heatmaps: { enabled: true, share: 1 } };
    init();
    await vi.waitFor(() => expect(asked("/_m/v")).toHaveLength(1));
  });
});
