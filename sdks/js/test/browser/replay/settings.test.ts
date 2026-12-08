import { describe, expect, it } from "vitest";
import { parseSettings } from "../../../src/browser/replay/settings.js";

const REPLAY = { mode: "errors", share: 1, beforeErrorMs: 60000, afterErrorMs: 30000, maxLengthMs: 900000, hide: [] };

describe("parseSettings", () => {
  it("keeps the viewer link without a website id (the tunnel strips it) and never keeps the id", () => {
    expect(parseSettings({ replay: REPLAY, umami: { viewerUrl: "https://s.example/websites/w/replays" } })?.umami).toEqual({ viewerUrl: "https://s.example/websites/w/replays" });
    // Direct mode: the gate's answer still names the website; it is not kept.
    expect(parseSettings({ replay: REPLAY, umami: { websiteId: "w", viewerUrl: "v" } })?.umami).toEqual({ viewerUrl: "v" });
  });
});
