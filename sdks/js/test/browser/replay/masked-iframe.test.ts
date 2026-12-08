// @vitest-environment happy-dom
// A blocked same-origin iframe stays an empty box: rrweb 2.0.1 still serializes such an iframe's
// document once it loads (an `isAttachIframe` mutation), so the recorder must drop it. Its own file:
// happy-dom only loads iframe pages when allowed, and rrweb caches DOM accessors per module.
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { anonymizeUrl } from "../../../src/core/anonymize.js";
import { recordMasked } from "../../../src/browser/replay/masked.js";
import type { RrwebEvent } from "../../../src/browser/replay/pieces.js";
import { prepareRrwebEnvironment } from "./rrweb-env.js";

const SECRET = "Qinsideiframe";

beforeAll(() => {
  prepareRrwebEnvironment();
  // Iframe pages load here, offline: every page happy-dom fetches is answered from this interceptor.
  const settings = (window as unknown as { happyDOM: { settings: Record<string, unknown> & { fetch: Record<string, unknown> } } }).happyDOM.settings;
  settings.disableIframePageLoading = false;
  settings.enableIframePageLoading = true;
  settings.fetch.interceptor = {
    beforeAsyncRequest: async () => new Response(`<html><body><p title="${SECRET}">${SECRET}</p></body></html>`, { status: 200, headers: { "content-type": "text/html" } }),
  };
});
afterEach(() => vi.restoreAllMocks());

it("records nothing from inside a same-origin iframe", async () => {
  document.body.innerHTML = `<iframe id="frame" src="/embedded"></iframe>`;
  await vi.waitFor(() => expect((document.getElementById("frame") as HTMLIFrameElement).contentDocument?.body?.innerHTML).toContain(SECRET));
  const events: RrwebEvent[] = [];
  const recorder = recordMasked({ hide: [], anonymize: (url) => anonymizeUrl(url) }, (batch) => events.push(...batch));
  await new Promise((resolve) => setTimeout(resolve, 100));
  recorder.stop();

  expect(events.some((e) => e.type === 2)).toBe(true);
  const out = JSON.stringify(events);
  expect(out).not.toContain("Qinsideiframe");
  expect(out).not.toContain(`"${"*".repeat(SECRET.length)}"`); // not even masked: the frame is an empty box
  expect(out).not.toContain('"isAttachIframe"');
});
