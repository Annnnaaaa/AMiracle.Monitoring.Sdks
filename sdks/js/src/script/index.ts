// The <script src="https://.../amiracle-monitoring.js" data-app="..." ...> entry (brief Step 5):
// reads this script tag's own `data-*` attributes and calls `initMonitoring` with exactly the
// values they spell out, so a page with no build step at all can still turn on monitoring. tsup
// bundles this as a single, dependency-free IIFE (tsup.config.ts) -- everything this module's
// import graph needs (Sentry, web-vitals, the OpenTelemetry web SDK) ships in that one file,
// since a plain <script> tag has no module resolution of its own.

import { initMonitoring, type BrowserOptions } from "../browser/index.js";

/** `data-errors="false"` (and the other feature switches) turns that feature off; any other
 *  value, or the attribute being present at all with no value, counts as "on"; the attribute's
 *  total absence means "unset" (`initMonitoring`'s own default, true, applies) rather than "off". */
function readBoolAttr(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  return value !== "false";
}

/** Parses one `<script>` element's `data-*` attributes into `BrowserOptions`. Returns undefined
 *  -- "nothing runs" -- when `data-app` is missing, after a single `console.warn` (brief Step 5:
 *  "a missing data-app → nothing runs, and one console.warn"). Exported for tests, which build a
 *  `<script>` element directly rather than relying on a real page's script execution order. */
export function readOptions(script: HTMLScriptElement): BrowserOptions | undefined {
  const data = script.dataset;
  const app = data.app;
  if (!app) {
    console.warn('AMiracle.Monitoring: the <script> tag is missing data-app; monitoring is not started.');
    return undefined;
  }

  return {
    app,
    env: data.env,
    release: data.release,
    transport: data.transport === "direct" ? "direct" : data.transport === "tunnel" ? "tunnel" : undefined,
    tunnel: data.tunnel,
    ingestUrl: data.ingestUrl,
    publicKey: data.publicKey,
    dsn: data.dsn,
    umamiUrl: data.umamiUrl,
    umamiWebsiteId: data.umamiWebsiteId,
    errors: readBoolAttr(data.errors),
    analytics: readBoolAttr(data.analytics),
    vitals: readBoolAttr(data.vitals),
    traces: readBoolAttr(data.traces),
    replay: readBoolAttr(data.replay),
    events: readEventsAttr(data.events),
  };
}

/** `data-events="offer_sent,offer_viewed"` -> `["offer_sent", "offer_viewed"]` (global
 *  constraints: "event names from a fixed set"; controller ruling R9). Absent -- `track()`
 *  accepts any name, same as omitting `BrowserOptions.events` entirely. */
function readEventsAttr(value: string | undefined): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  return names.length > 0 ? names : undefined;
}

/** Reads `script` (default: the currently-executing `<script>` element, the only reliable way a
 *  classic synchronous script can find its own tag) and starts monitoring from its attributes.
 *  A `null`/`undefined` script (no `document.currentScript` -- e.g. this module loaded some
 *  other way) is a silent no-op, not a warning: only a *present* tag with no `data-app` warns. */
export function autoInit(script: HTMLScriptElement | null | undefined = document.currentScript as HTMLScriptElement | null): void {
  if (!script) return;
  const opts = readOptions(script);
  if (!opts) return;
  initMonitoring(opts);
}

autoInit();
