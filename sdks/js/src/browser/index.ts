// The browser entry point: `import { initMonitoring, track, captureError } from
// "@annnnaaaa/monitoring/browser"`. One call wires up errors, analytics, vitals and traces,
// each independently switchable (default on) and, for the two with a sizeable dependency of
// their own (Sentry for errors, the OpenTelemetry web SDK for traces), loaded only through a
// dynamic `import()` when its flag is actually true -- a static top-level import ships in the
// bundle regardless of any runtime check, so keeping a disabled feature's library out of the
// bundle requires exactly this (bundle budget, brief Step 3/4; Task 9 measures and enforces it).
// `analytics`/`vitals`/`navigation` have no comparably heavy dependency of their own (`vitals.ts`
// already defers the `web-vitals` package itself inside its own dynamic import), so they stay
// statically imported for simplicity.
//
// Idempotent (Review Focus 1): a second `initMonitoring()` call -- React StrictMode, a dev hot
// reload re-running the same module instance, or simply an app calling it twice -- does nothing
// at all, not even a second look at its arguments, so there is exactly one exporter per signal,
// one set of listeners, and one initial page view.

import { anonymizeUrl } from "../core/anonymize.js";
import { type AnalyticsConfig, isDoNotTrack, sendEvent, sendPageView } from "./analytics.js";
import { startNavigationTracking } from "./navigation.js";

export interface BrowserOptions {
  app: string;
  env?: string;
  release?: string;
  transport?: "tunnel" | "direct";
  tunnel?: string;
  // Direct mode.
  ingestUrl?: string;
  publicKey?: string;
  dsn?: string;
  umamiUrl?: string;
  umamiWebsiteId?: string;
  errors?: boolean;
  analytics?: boolean;
  vitals?: boolean;
  traces?: boolean;
  /** Session replay and heatmaps (default true: the code-level switch; the app's Monitoring
   *  settings decide whether anything is recorded). Follows analytics and Do Not Track. */
  replay?: boolean;
  /** Optional consent gate: nothing is requested or recorded while this returns false. See also
   *  `setReplayConsent`. */
  replayConsent?: () => boolean;
  traceSampleRatio?: number;
  tracePropagation?: string[];
  anonymizeUrl?: (url: string) => string;
  allowQuery?: string[];
  respectDoNotTrack?: boolean;
  /** Restricts `track()` to this fixed set of event names (global constraints: "event names
   *  from a fixed set"; controller ruling R9). Omitted: any name is accepted, same as before
   *  this option existed. */
  events?: readonly string[];
}

interface ResolvedConfig {
  app: string;
  env: string;
  release: string;
  transport: "tunnel" | "direct";
  tunnel: string;
  ingestUrl?: string;
  publicKey?: string;
  dsn?: string;
  umamiUrl?: string;
  umamiWebsiteId?: string;
  errors: boolean;
  analytics: boolean;
  vitals: boolean;
  traces: boolean;
  replay: boolean;
  replayConsent?: () => boolean;
  traceSampleRatio: number;
  tracePropagation: string[];
  anonymize: (url: string) => string;
  respectDoNotTrack: boolean;
  resource: Record<string, string>;
  events: readonly string[] | undefined;
}

interface ErrorsHandleLike {
  captureError(error: unknown): void;
}

interface State {
  config: ResolvedConfig;
  analyticsConfig: AnalyticsConfig;
  errorsHandle?: ErrorsHandleLike;
  /** Event names already warned about (controller ruling R9): one `console.warn` per distinct
   *  rejected name, not one per `track()` call. */
  warnedEventNames: Set<string>;
  replayScheduled: boolean;
}

// Idempotent (Review Focus 1), the same pattern as node/index.ts's `current`: a shared module
// instance (true even across two `initMonitoring()` calls made by different parts of an app, or
// by React StrictMode's double effect run) means exactly one of everything.
let state: State | undefined;
/** `setReplayConsent`'s last word; overrides `replayConsent()`. Module-level so a call before `initMonitoring` counts. */
let consentOverride: boolean | undefined;

function resolveConfig(opts: BrowserOptions): ResolvedConfig {
  const app = nonEmpty(opts.app);
  if (!app) console.warn('AMiracle.Monitoring: initMonitoring requires "app"; using "unknown-app". Telemetry is still sent.');

  const allowQuery = opts.allowQuery ?? ["lang"];
  const anonymize = opts.anonymizeUrl ?? ((url: string): string => anonymizeUrl(url, { allowQuery }));

  let traceSampleRatio = opts.traceSampleRatio ?? 1;
  if (!(traceSampleRatio >= 0 && traceSampleRatio <= 1)) {
    console.warn(`AMiracle.Monitoring: traceSampleRatio ${traceSampleRatio} is outside 0..1; sampling every trace`);
    traceSampleRatio = 1;
  }

  const env = nonEmpty(opts.env) ?? "unknown";
  const release = nonEmpty(opts.release) ?? "";
  const resolvedApp = app ?? "unknown-app";

  return {
    app: resolvedApp,
    env,
    release,
    transport: opts.transport === "direct" ? "direct" : "tunnel",
    tunnel: nonEmpty(opts.tunnel) ?? "/_m",
    ingestUrl: opts.ingestUrl,
    publicKey: opts.publicKey,
    dsn: opts.dsn,
    umamiUrl: opts.umamiUrl,
    umamiWebsiteId: opts.umamiWebsiteId,
    errors: opts.errors ?? true,
    analytics: opts.analytics ?? true,
    vitals: opts.vitals ?? true,
    replay: opts.replay ?? true,
    replayConsent: opts.replayConsent,
    traces: opts.traces ?? false, // off by default (decision 2026-10-31): about +100 ms TBT in the pilot
    traceSampleRatio,
    tracePropagation: opts.tracePropagation ?? [],
    anonymize,
    respectDoNotTrack: opts.respectDoNotTrack ?? true,
    resource: {
      app: resolvedApp,
      env,
      release,
      "deployment.environment.name": env,
      "service.version": release,
    },
    events: opts.events,
  };
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Direct mode needs per-feature credentials this package never defaults or guesses (global
 * constraints: inert without configuration). Left unchecked, a feature missing its credential
 * either does nothing with no explanation, or -- vitals/traces, before this fix -- sends
 * unauthenticated and gets rejected by the gate (controller ruling R11: never send
 * unauthenticated; warn naming the missing option instead of failing silently). Mutates `config`
 * in place, before anything is wired up, so a disabled feature's module is never even imported.
 */
function disableUnconfiguredDirectModeFeatures(config: ResolvedConfig): void {
  if (config.transport !== "direct") return;

  const warnOff = (feature: string, option: string): void =>
    console.warn(`AMiracle.Monitoring: ${feature} are off in direct mode: ${option} is not set`);

  if (config.errors && !config.dsn) {
    warnOff("errors", "dsn");
    config.errors = false;
  }
  if (config.analytics && (!config.umamiUrl || !config.umamiWebsiteId)) {
    warnOff("analytics", !config.umamiUrl ? "umamiUrl" : "umamiWebsiteId");
    config.analytics = false;
  }
  if (config.vitals && (!config.ingestUrl || !config.publicKey)) {
    warnOff("vitals", !config.ingestUrl ? "ingestUrl" : "publicKey");
    config.vitals = false;
  }
  // Replay is on by default, so a direct-mode app without the four values it needs is simply inert (no warning).
  if (config.replay && (!config.ingestUrl || !config.publicKey || !config.umamiUrl || !config.umamiWebsiteId)) config.replay = false;
  if (config.traces && (!config.ingestUrl || !config.publicKey)) {
    warnOff("traces", !config.ingestUrl ? "ingestUrl" : "publicKey");
    config.traces = false;
  }
}

/**
 * URL prefixes/patterns this app's own telemetry goes to (controller ruling R10): without an
 * ignore list, `traces.ts`'s fetch/XHR instrumentation would trace this package's OWN export
 * calls -- a feedback loop (each export creates a span that gets exported again) that also
 * silently eats the tunnel's ~30/min-per-visitor budget. Built here (not in traces.ts) so
 * `index.ts` -- the one module allowed to know every feature's destination -- stays the only
 * place that computes it; traces.ts only ever sees the finished list.
 */
/** Exported for tests only (the same reasoning as node/sentry.ts's `scrubRequest`): a review
 *  fix needs this list's exact shape independently verifiable, not just its effect through a
 *  live `FetchInstrumentation` run. */
export function buildIgnoreUrls(config: ResolvedConfig): Array<string | RegExp> {
  if (config.transport === "tunnel") {
    // Not anchored at the string's start: instrumentation-fetch/xhr's `ignoreUrls` matches
    // against the fully-resolved request URL (e.g. "http://localhost:3000/_m/t"), not the
    // relative path this app's own code called `fetch` with -- their own doc calls this a
    // "partial match".
    return [new RegExp(`${escapeRegExpForIgnoreUrl(config.tunnel)}/[tleacvr]$`)];
  }
  const urls: Array<string | RegExp> = [];
  if (config.ingestUrl) urls.push(new RegExp(`^${escapeRegExpForIgnoreUrl(config.ingestUrl.replace(/\/+$/, ""))}/v1/`));
  if (config.umamiUrl) urls.push(new RegExp(`^${escapeRegExpForIgnoreUrl(config.umamiUrl.replace(/\/+$/, ""))}/api/(send|record)$`));
  const dsnIgnoreUrl = buildDsnIgnoreUrl(config.dsn);
  if (dsnIgnoreUrl) urls.push(dsnIgnoreUrl);
  return urls;
}

/**
 * Scoped to the DSN's own ingest path, `/api/<projectId>/(envelope|store)/` on the DSN's host --
 * review fix: an earlier version ignored the DSN host's root (`^https?://<host>/`), which would
 * also ignore every one of the app's OWN API calls whenever its error-ingest host (e.g.
 * GlitchTip) shares a domain with its own API (a common self-hosted setup: both behind the same
 * reverse proxy). `projectId` is read the same way core/settings.ts's `normalizeDsn` does: the
 * DSN's path, trimmed of slashes.
 */
function buildDsnIgnoreUrl(dsn: string | undefined): RegExp | undefined {
  if (!dsn) return undefined;
  try {
    const parsed = new URL(dsn);
    const projectId = parsed.pathname.replace(/^\/+|\/+$/g, "");
    if (!projectId) return undefined;
    return new RegExp(`^https?://${escapeRegExpForIgnoreUrl(parsed.host)}/api/${escapeRegExpForIgnoreUrl(projectId)}/(envelope|store)/`);
  } catch {
    // An invalid DSN already disables errors entirely (core/settings.ts's DSN validation, and
    // disableUnconfiguredDirectModeFeatures above); nothing to ignore here either way.
    return undefined;
  }
}

function escapeRegExpForIgnoreUrl(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function initMonitoring(opts: BrowserOptions): void {
  if (typeof window === "undefined") return; // no-op outside a browser (e.g. imported during SSR)
  if (state) {
    console.warn("AMiracle.Monitoring: initMonitoring was called more than once; the later call was ignored. Configure it in one place.");
    return;
  }

  const config = resolveConfig(opts);
  disableUnconfiguredDirectModeFeatures(config);
  const ignoreUrls = buildIgnoreUrls(config);
  const analyticsConfig: AnalyticsConfig = {
    transport: config.transport,
    tunnel: config.tunnel,
    umamiUrl: config.umamiUrl,
    umamiWebsiteId: config.umamiWebsiteId,
    anonymize: config.anonymize,
    respectDoNotTrack: config.respectDoNotTrack,
  };
  state = { config, analyticsConfig, warnedEventNames: new Set(), replayScheduled: false };

  if (config.analytics) {
    startNavigationTracking(config.anonymize, (url) => sendPageView(analyticsConfig, url));
  }

  scheduleReplay();

  if (config.errors) {
    void import("./errors.js")
      .then(({ startErrors }) => {
        if (!state) return; // startMonitoring was never called again, but defends against a future shutdown() path
        state.errorsHandle = startErrors({
          app: config.app,
          env: config.env,
          release: config.release,
          transport: config.transport,
          tunnel: config.tunnel,
          dsn: config.dsn,
          anonymize: config.anonymize,
        });
      })
      .catch(() => undefined); // telemetry never throws into the app (global constraints)
  }

  if (config.vitals) {
    void import("./vitals.js")
      .then(({ startVitals }) =>
        startVitals({
          resource: config.resource,
          transport: config.transport,
          tunnel: config.tunnel,
          ingestUrl: config.ingestUrl,
          publicKey: config.publicKey,
          anonymize: config.anonymize,
        }),
      )
      .catch(() => undefined);
  }

  if (config.traces) {
    void import("./traces.js")
      .then(({ startTraces }) =>
        startTraces({
          resource: config.resource,
          transport: config.transport,
          tunnel: config.tunnel,
          ingestUrl: config.ingestUrl,
          publicKey: config.publicKey,
          traceSampleRatio: config.traceSampleRatio,
          tracePropagation: config.tracePropagation,
          anonymize: config.anonymize,
          ignoreUrls,
        }),
      )
      .catch(() => undefined);
  }
}

/** Replay follows analytics: off with analytics off, with Do Not Track, or without consent. */
function replayAllowed(): boolean {
  if (!state?.config.replay || !state.config.analytics) return false;
  if (state.config.respectDoNotTrack && isDoNotTrack()) return false;
  try {
    return consentOverride ?? state.config.replayConsent?.() ?? true;
  } catch {
    return false;
  }
}

/** After first paint (the `load` event, then an idle moment) the lazy replay chunk decides whether
 *  this page records. Nothing is requested before that, and never when a cheap check says no. */
function scheduleReplay(): void {
  const s = state;
  if (!s || s.replayScheduled || !replayAllowed()) return;
  s.replayScheduled = true;
  const run = (): void => {
    const idle = (window as { requestIdleCallback?: (cb: () => void) => void }).requestIdleCallback;
    const go = (): void => {
      s.replayScheduled = false; // a later grant of consent may schedule again; startReplay runs once
      if (state !== s || !replayAllowed()) return;
      const { analyticsConfig, config } = s;
      void import("./replay/start.js")
        .then(({ startReplay }) => startReplay({ ...analyticsConfig, ingestUrl: config.ingestUrl, publicKey: config.publicKey }, replayAllowed))
        .catch(() => undefined);
    };
    if (idle) idle(go);
    else setTimeout(go, 1);
  };
  if (document.readyState === "complete") run();
  else window.addEventListener("load", run, { once: true });
}

/** Grants or withdraws consent for replay and heatmaps. Granting after a declined start lets this
 *  page start; withdrawing stops a start that has not requested its token yet. */
export function setReplayConsent(granted: boolean): void {
  consentOverride = granted;
  if (granted) scheduleReplay();
}

/** Fixed, primitive-only props (global constraints: "property values primitive only"); anything
 *  else is dropped by `analytics.ts`'s `filterPrimitiveProps`, not stringified.
 *
 * `BrowserOptions.events`, when given, restricts `event` to that fixed set (global constraints:
 * "event names from a fixed set"; controller ruling R9): a name outside it is dropped, with one
 * `console.warn` per distinct rejected name rather than one per call, so a hot loop calling
 * `track()` with a typo'd name cannot flood the console. Omitted `events` accepts any name,
 * unchanged from before this option existed. */
export function track(event: string, props?: Record<string, string | number | boolean>): void {
  if (!state?.config.analytics) return;
  if (state.config.events && !state.config.events.includes(event)) {
    if (!state.warnedEventNames.has(event)) {
      state.warnedEventNames.add(event);
      console.warn(`AMiracle.Monitoring: track("${event}") was dropped: "${event}" is not in the configured events list`);
    }
    return;
  }
  try {
    sendEvent(state.analyticsConfig, event, props);
  } catch {
    // Telemetry never throws into the app (global constraints).
  }
}

export function captureError(error: unknown): void {
  try {
    state?.errorsHandle?.captureError(error);
  } catch {
    // Telemetry never throws into the app (global constraints).
  }
}

/** Test-only: lets each test start initMonitoring from a clean slate within the same module
 *  instance, the way a real page load would. Not part of the public API (not re-exported from
 *  package.json's "./browser" subpath types; tests reach it via a deep relative import). */
export function resetMonitoringStateForTests(): void {
  state = undefined;
  consentOverride = undefined;
}
