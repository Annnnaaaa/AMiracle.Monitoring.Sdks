// SPA navigation detection for the analytics page-view (spec §2; Review Focus 5): "a page view
// only when the anonymized PATH changes; no page view for hash-only or query-only changes." The
// comparison below deliberately drops both the query string and the hash from the anonymized URL
// before comparing -- `anonymizeUrl` itself keeps the hash and any allow-listed query values
// (core/anonymize.ts), which is right for the URL actually *sent* with the page view, but wrong
// for deciding *whether* to send one: a hash-only or query-only edit must never count as a new
// route, even when the hash or an allow-listed query value differs.
//
// `history.pushState`/`replaceState` are patched exactly once per page (module-level state, not
// per-call): React StrictMode, a dev hot reload, or a second `initMonitoring()` call must not
// install a second pair of listeners and must not double-count a page view (Review Focus 1).

let patched = false;
let lastRouteKey: string | undefined;
let originalPushState: History["pushState"] | undefined;
let originalReplaceState: History["replaceState"] | undefined;
let popstateListener: (() => void) | undefined;

export type AnonymizeFn = (url: string) => string;

/** The part of an anonymized URL that identifies the "route" for change detection: the
 *  anonymized path only, with any query string or hash stripped back off. */
export function routeKey(anonymizedUrl: string): string {
  const cut = anonymizedUrl.search(/[?#]/);
  return cut === -1 ? anonymizedUrl : anonymizedUrl.slice(0, cut);
}

/**
 * Starts (idempotently) watching for SPA navigations and calls `onPageView` with the full
 * anonymized current URL whenever the route actually changes -- once immediately for the current
 * location, and again on `pushState`, `replaceState`, and `popstate`.
 */
export function startNavigationTracking(anonymize: AnonymizeFn, onPageView: (anonymizedUrl: string) => void): void {
  const notify = (): void => {
    const full = anonymize(currentUrl());
    const key = routeKey(full);
    if (key === lastRouteKey) return;
    lastRouteKey = key;
    onPageView(full);
  };

  notify();
  if (patched) return;
  patched = true;

  const history = window.history;
  originalPushState = history.pushState.bind(history);
  originalReplaceState = history.replaceState.bind(history);
  const originalPush = originalPushState;
  const originalReplace = originalReplaceState;

  history.pushState = function (this: History, ...args: Parameters<History["pushState"]>): void {
    originalPush(...args);
    notify();
  };
  history.replaceState = function (this: History, ...args: Parameters<History["replaceState"]>): void {
    originalReplace(...args);
    notify();
  };
  popstateListener = notify;
  window.addEventListener("popstate", popstateListener);
}

function currentUrl(): string {
  return window.location.pathname + window.location.search + window.location.hash;
}

/** Test-only: lets each test start from a clean slate without reloading the module registry --
 *  unlike a real page, a single happy-dom `window` is reused across every test in a file, so
 *  this also physically restores `history.pushState`/`replaceState` and removes the `popstate`
 *  listener, undoing `startNavigationTracking`'s patch rather than just forgetting about it. */
export function resetNavigationStateForTests(): void {
  if (typeof window !== "undefined") {
    if (originalPushState) window.history.pushState = originalPushState;
    if (originalReplaceState) window.history.replaceState = originalReplaceState;
    if (popstateListener) window.removeEventListener("popstate", popstateListener);
  }
  patched = false;
  lastRouteKey = undefined;
  originalPushState = undefined;
  originalReplaceState = undefined;
  popstateListener = undefined;
}
