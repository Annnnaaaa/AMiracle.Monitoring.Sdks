// @vitest-environment happy-dom
// The per-page decision, end to end through initMonitoring: what is (not) requested, and when.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetNavigationStateForTests } from "../../../src/browser/navigation.js";

const { startRecorderMock } = vi.hoisted(() => ({ startRecorderMock: vi.fn() }));
vi.mock("../../../src/browser/replay/recorder.js", () => ({ startRecorder: startRecorderMock }));

import { initMonitoring, resetMonitoringStateForTests, setReplayConsent } from "../../../src/browser/index.js";
import { resetHeatmapsForTests } from "../../../src/browser/replay/heatmaps.js";
import { resetReplayForTests } from "../../../src/browser/replay/start.js";
import { resetPaceForTests } from "../../../src/browser/replay/pace.js";

const SETTINGS = {
  replay: { mode: "errors", share: 1, beforeErrorMs: 60000, afterErrorMs: 30000, maxLengthMs: 900000, hide: [] },
  heatmaps: { enabled: false, share: 0 },
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("replay decision", () => {
  let routes: Record<string, () => Response | Promise<Response>>;
  let fetchMock: ReturnType<typeof vi.fn>;
  const urls = () => fetchMock.mock.calls.map((c: unknown[]) => String(c[0]));
  const asked = (suffix: string) => urls().filter((u) => u.endsWith(suffix));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

  beforeEach(() => {
    resetPaceForTests();
    resetMonitoringStateForTests();
    resetNavigationStateForTests();
    resetReplayForTests();
    startRecorderMock.mockClear();
    routes = {
      "/_m/c": () => json(SETTINGS),
      "/_m/v": () => json({ cache: "tok-1" }),
    };
    fetchMock = vi.fn((url: string) => Promise.resolve(routes[url]?.() ?? new Response(null, { status: 204 })));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(window.navigator, "doNotTrack", { value: undefined, configurable: true });
    window.history.pushState(null, "", "/notes/123456?secret=1");
  });
  afterEach(() => {
    resetHeatmapsForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const init = (extra: Record<string, unknown> = {}) => initMonitoring({ app: "site", errors: false, vitals: false, ...extra });

  describe("nothing is requested when", () => {
    it("replay is false", async () => {
      init({ replay: false });
      await settle();
      expect(asked("/_m/c")).toHaveLength(0);
    });
    it("analytics is off", async () => {
      init({ analytics: false });
      await settle();
      expect(urls()).toEqual([]);
    });
    it("Do Not Track is set", async () => {
      Object.defineProperty(window.navigator, "doNotTrack", { value: "1", configurable: true });
      init();
      await settle();
      expect(asked("/_m/c")).toHaveLength(0);
      expect(asked("/_m/v")).toHaveLength(0);
    });
    it("consent is required and not granted, until it is granted", async () => {
      init({ replayConsent: () => false });
      await settle();
      expect(asked("/_m/c")).toHaveLength(0);

      setReplayConsent(true);
      await vi.waitFor(() => expect(asked("/_m/c")).toHaveLength(1));
      await vi.waitFor(() => expect(startRecorderMock).toHaveBeenCalledTimes(1));
    });
    it("consent is withdrawn", async () => {
      init({ replayConsent: () => true });
      setReplayConsent(false);
      await settle();
      expect(asked("/_m/c")).toHaveLength(0);
    });
  });

  it("consent withdrawn while the settings are in flight stops the page before the token request; a later grant resumes without a second fetch", async () => {
    let release!: () => void;
    routes["/_m/c"] = () => new Promise<Response>((resolve) => (release = () => resolve(json(SETTINGS))));
    init({ replayConsent: () => true });
    await vi.waitFor(() => expect(asked("/_m/c")).toHaveLength(1));
    setReplayConsent(false);
    release();
    await settle();
    expect(asked("/_m/v")).toHaveLength(0);
    expect(startRecorderMock).not.toHaveBeenCalled();

    setReplayConsent(true);
    await vi.waitFor(() => expect(startRecorderMock).toHaveBeenCalledTimes(1));
    expect(asked("/_m/c")).toHaveLength(1);
    expect(startRecorderMock.mock.calls[0]![0].allowed()).toBe(true);
    setReplayConsent(false);
    expect(startRecorderMock.mock.calls[0]![0].allowed()).toBe(false);
  });

  it("heatmaps started by the page stop sending once setReplayConsent(false) is called", async () => {
    routes["/_m/c"] = () => json({ replay: { mode: "off" }, heatmaps: { enabled: true, share: 1 } });
    init();
    await vi.waitFor(() => expect(asked("/_m/v")).toHaveLength(1));
    await settle();
    setReplayConsent(false);
    const click = new MouseEvent("click", { bubbles: true, button: 0 });
    Object.defineProperty(click, "isTrusted", { value: true });
    document.body.dispatchEvent(click);
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    expect(asked("/_m/r")).toHaveLength(0);
  });

  it("fetches the settings once, only after the page has loaded", async () => {
    Object.defineProperty(document, "readyState", { value: "loading", configurable: true });
    init();
    await settle();
    expect(asked("/_m/c")).toHaveLength(0);

    Object.defineProperty(document, "readyState", { value: "complete", configurable: true });
    window.dispatchEvent(new Event("load"));
    await vi.waitFor(() => expect(startRecorderMock).toHaveBeenCalledTimes(1));
    expect(asked("/_m/c")).toHaveLength(1);

    setReplayConsent(true); // a second start attempt must not fetch again
    await settle();
    expect(asked("/_m/c")).toHaveLength(1);
    Reflect.deleteProperty(document, "readyState");
  });

  it("asks the tunnel for a token with the page's anonymized context, then hands it to the recorder", async () => {
    init();
    await vi.waitFor(() => expect(startRecorderMock).toHaveBeenCalledTimes(1));

    const call = fetchMock.mock.calls.find((c: unknown[]) => c[0] === "/_m/v")!;
    const body = JSON.parse((call[1] as RequestInit).body as string);
    expect(body.url).toBe("/notes/:id");
    expect(body).not.toHaveProperty("website");
    expect(startRecorderMock.mock.calls[0]![0].token).toBe("tok-1");
  });

  describe("a failing settings request leaves no recorder, no token request, no throw", () => {
    const failures: Record<string, () => Response | Promise<Response>> = {
      "500": () => json({}, 500),
      "malformed JSON": () => new Response("{not json", { status: 200 }),
      "not an object": () => json([1, 2]),
      "no replay block": () => json({ heatmaps: { enabled: true, share: 1 } }),
      "a share outside 0..1": () => json({ ...SETTINGS, replay: { ...SETTINGS.replay, share: 7 } }),
      "a mode that is off": () => json({ replay: { mode: "off" }, heatmaps: { enabled: false } }),
      "an unknown mode": () => json({ replay: { mode: "everything", share: 1 }, heatmaps: { enabled: false } }),
      "a rejected fetch": () => Promise.reject(new Error("offline")),
    };
    for (const [name, answer] of Object.entries(failures)) {
      it(name, async () => {
        routes["/_m/c"] = answer;
        const unhandled = vi.fn();
        process.on("unhandledRejection", unhandled);
        expect(() => init()).not.toThrow();
        await vi.waitFor(() => expect(asked("/_m/c")).toHaveLength(1));
        await settle();
        process.off("unhandledRejection", unhandled);

        expect(asked("/_m/v")).toHaveLength(0);
        expect(startRecorderMock).not.toHaveBeenCalled();
        expect(unhandled).not.toHaveBeenCalled();
        expect(asked("/_m/a").length).toBeGreaterThan(0); // analytics keeps working
      });
    }

    it("no answer within 3 s", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let signal: AbortSignal | undefined;
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        if (url !== "/_m/c") return Promise.resolve(routes[url]?.() ?? new Response(null, { status: 204 }));
        signal = init?.signal ?? undefined;
        return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      });
      init();
      await vi.advanceTimersByTimeAsync(50);
      expect(asked("/_m/c")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2900);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(signal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(50);

      expect(asked("/_m/v")).toHaveLength(0);
      expect(startRecorderMock).not.toHaveBeenCalled();
    });

    it("a failed token request records nothing", async () => {
      routes["/_m/v"] = () => json({}, 500);
      init();
      await vi.waitFor(() => expect(asked("/_m/v")).toHaveLength(1));
      await settle();
      expect(startRecorderMock).not.toHaveBeenCalled();
    });

    it("an answer with no cache records nothing", async () => {
      routes["/_m/v"] = () => new Response(null, { status: 204 });
      init();
      await vi.waitFor(() => expect(asked("/_m/v")).toHaveLength(1));
      await settle();
      expect(startRecorderMock).not.toHaveBeenCalled();
    });
  });

  describe("the share draws", () => {
    const withShares = (replay: number, heatmaps: number) => {
      routes["/_m/c"] = () => json({ replay: { ...SETTINGS.replay, share: replay }, heatmaps: { enabled: true, share: heatmaps } });
    };

    it("are made once per page load and independently", async () => {
      withShares(0.4, 0.6);
      const random = vi.spyOn(Math, "random").mockReturnValueOnce(0.5).mockReturnValueOnce(0.5);
      init();
      await vi.waitFor(() => expect(asked("/_m/v")).toHaveLength(1));
      await settle();

      // 0.5 >= 0.4: replay not picked. 0.5 < 0.6: heatmaps picked.
      expect(startRecorderMock).not.toHaveBeenCalled();
      expect(random).toHaveBeenCalledTimes(2);
      setReplayConsent(true);
      await settle();
      expect(random).toHaveBeenCalledTimes(2);
    });

    it("no token is requested when neither picked the page", async () => {
      withShares(0.1, 0.1);
      vi.spyOn(Math, "random").mockReturnValue(0.9);
      init();
      await vi.waitFor(() => expect(asked("/_m/c")).toHaveLength(1));
      await settle();
      expect(asked("/_m/v")).toHaveLength(0);
      expect(startRecorderMock).not.toHaveBeenCalled();
    });

    it("a mode of off never loads the recorder, even with every share at 1", async () => {
      routes["/_m/c"] = () => json({ replay: { mode: "off" }, heatmaps: { enabled: true, share: 1 } });
      init();
      await vi.waitFor(() => expect(asked("/_m/v")).toHaveLength(1));
      await settle();
      expect(startRecorderMock).not.toHaveBeenCalled();
    });
  });

  it("a browser without CompressionStream never starts the recorder and asks for no token (Review Focus 5)", async () => {
    vi.stubGlobal("CompressionStream", undefined);
    init();
    await vi.waitFor(() => expect(asked("/_m/c")).toHaveLength(1));
    await settle();
    expect(asked("/_m/v")).toHaveLength(0);
    expect(startRecorderMock).not.toHaveBeenCalled();
  });

  it("direct mode: settings from the gate with the public key, token from Umami's identify", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === "https://ingest.example.com/v1/config") return Promise.resolve(json(SETTINGS));
      if (url === "https://umami.example.com/api/send") return Promise.resolve(json({ cache: "tok-d" }));
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    init({
      transport: "direct",
      ingestUrl: "https://ingest.example.com/",
      publicKey: "amk_pub_1",
      umamiUrl: "https://umami.example.com",
      umamiWebsiteId: "web-1",
    });
    await vi.waitFor(() => expect(startRecorderMock).toHaveBeenCalledTimes(1));

    const config = fetchMock.mock.calls.find((c: unknown[]) => c[0] === "https://ingest.example.com/v1/config")!;
    expect((config[1] as RequestInit).headers).toMatchObject({ authorization: "Bearer amk_pub_1" });
    const identify = fetchMock.mock.calls
      .filter((c: unknown[]) => c[0] === "https://umami.example.com/api/send")
      .map((c: unknown[]) => JSON.parse((c[1] as RequestInit).body as string))
      .find((b: { type: string }) => b.type === "identify");
    expect(identify.payload).toMatchObject({ website: "web-1", hostname: expect.any(String), url: "/notes/:id" });
    expect(identify.payload).not.toHaveProperty("id");
    expect(identify.payload).not.toHaveProperty("data");
    expect(startRecorderMock.mock.calls[0]![0].token).toBe("tok-d");
  });

  it("direct mode without the gate or Umami values is inert", async () => {
    init({ transport: "direct", umamiUrl: "https://umami.example.com", umamiWebsiteId: "web-1" });
    await settle();
    expect(urls().every((u) => u.startsWith("https://umami.example.com/api/send"))).toBe(true);
  });

  it("heatmaps work end to end and nothing is written to any browser storage", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const open = vi.fn();
    vi.stubGlobal("indexedDB", { open });
    const cookieSet = vi.spyOn(document, "cookie", "set");
    routes["/_m/c"] = () => json({ replay: { mode: "off" }, heatmaps: { enabled: true, share: 1 } });

    init();
    await vi.waitFor(() => expect(asked("/_m/v")).toHaveLength(1));
    await settle();
    window.dispatchEvent(new Event("pagehide"));
    await settle();

    expect(setItem).not.toHaveBeenCalled();
    expect(cookieSet).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(document.cookie).toBe("");
  });
});
