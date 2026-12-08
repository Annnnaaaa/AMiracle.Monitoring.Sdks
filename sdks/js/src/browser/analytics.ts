// Our own Umami client (spec §2; global constraints "Analytics: no cookies, no storage; Do Not
// Track respected by default; ... property values primitive only"). Tunnel mode posts the
// Umami 3.4 payload shape with no `website` field (the tunnel's own credential, added server-side
// -- tunnel/forward.ts's forwardUmami); direct mode includes `website` itself, since there is no
// server in front of it to add it. No cookies or storage are read or written anywhere here.

import { scrubText } from "../core/scrub.js";
import { send } from "./transport.js";

const MAX_TITLE_LENGTH = 500;

export interface AnalyticsConfig {
  transport: "tunnel" | "direct";
  tunnel: string;
  umamiUrl?: string;
  umamiWebsiteId?: string;
  anonymize: (url: string) => string;
  respectDoNotTrack: boolean;
}

export type PrimitiveProps = Record<string, string | number | boolean>;

export function isDoNotTrack(): boolean {
  const nav = navigator as Navigator & { doNotTrack?: string; msDoNotTrack?: string };
  const w = window as Window & { doNotTrack?: string };
  return nav.doNotTrack === "1" || nav.doNotTrack === "yes" || nav.msDoNotTrack === "1" || w.doNotTrack === "1";
}

/** Keeps only primitive (string/number/boolean) property values (global constraints: "property
 *  values primitive only"); drops anything else -- objects, arrays, functions, null, undefined --
 *  rather than stringifying it, since a dropped value is safer than a silently-wrong one. */
export function filterPrimitiveProps(props: Record<string, unknown> | undefined): PrimitiveProps | undefined {
  if (!props) return undefined;
  const out: PrimitiveProps = {};
  let any = false;
  for (const [key, value] of Object.entries(props)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out[key] = value;
      any = true;
    }
  }
  return any ? out : undefined;
}

function buildPayload(config: AnalyticsConfig, name: string | undefined, data: PrimitiveProps | undefined): Record<string, unknown> {
  const url = config.anonymize(window.location.pathname + window.location.search + window.location.hash);
  const payload: Record<string, unknown> = {
    hostname: window.location.hostname,
    language: navigator.language,
    referrer: document.referrer ? config.anonymize(document.referrer) : "",
    screen: `${window.screen.width}x${window.screen.height}`,
    // Page titles carry names and ids ("Order #123 for Ann"): masked like any other text, and cut to
    // the 500 characters Umami's schema accepts (review I4).
    title: scrubText(document.title).slice(0, MAX_TITLE_LENGTH),
    url,
  };
  if (name) payload.name = name;
  if (data) payload.data = data;
  return payload;
}

/** The page context a page view carries (anonymized url, hostname, language, referrer, screen,
 *  scrubbed title), for the replay visit token's `identify` call. */
export function pageContext(config: AnalyticsConfig): Record<string, unknown> {
  return buildPayload(config, undefined, undefined);
}

function post(config: AnalyticsConfig, payload: Record<string, unknown>): void {
  if (config.respectDoNotTrack && isDoNotTrack()) return;

  let url: string;
  if (config.transport === "tunnel") {
    url = `${config.tunnel}/a`;
    // No website ID in the body: the tunnel owns that credential and stamps it server-side
    // (tunnel/forward.ts), the same way it owns the ingest key and the Sentry DSN.
  } else {
    if (!config.umamiUrl || !config.umamiWebsiteId) return; // inert without configuration (global constraints)
    url = `${config.umamiUrl.replace(/\/+$/, "")}/api/send`;
    payload.website = config.umamiWebsiteId;
  }

  send(url, JSON.stringify({ type: "event", payload }));
}

export function sendPageView(config: AnalyticsConfig, anonymizedUrl: string): void {
  // `anonymizedUrl` already reflects the current location the caller observed; buildPayload
  // recomputes the other fields fresh (title, referrer, screen) but reuses this exact url so the
  // page view matches whatever triggered it, even if location changed again since.
  const payload = buildPayload(config, undefined, undefined);
  payload.url = anonymizedUrl;
  post(config, payload);
}

export function sendEvent(config: AnalyticsConfig, event: string, props?: Record<string, unknown>): void {
  const payload = buildPayload(config, event, filterPrimitiveProps(props));
  post(config, payload);
}
