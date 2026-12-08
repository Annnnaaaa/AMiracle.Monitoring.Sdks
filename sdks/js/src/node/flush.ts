// Bounded waiting, shared by otel.ts, sentry.ts and index.ts. "Telemetry never harms an app"
// (global constraints) means a flush or shutdown call must come back on its own even when the
// endpoint is a black hole: this file is the one place that enforces a deadline.

/**
 * Resolves with the inner promise's value, or with `undefined` after `timeoutMs`, whichever is
 * first. Never rejects: a rejected inner promise resolves to `undefined` too, the same way a
 * timeout does. The inner promise keeps running in the background either way (nothing here
 * cancels it) -- that is fine, because nothing the SDK awaits does app-visible work on settling.
 */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), Math.max(0, timeoutMs));
    // A timer alone would keep Node's event loop alive until it fires; unref lets the process
    // exit immediately once real work (including this race) is done.
    if (typeof timer.unref === "function") timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

/**
 * Runs `work`, then flushes queued telemetry before returning the result -- the serverless
 * pattern (a function platform may freeze the process the instant the response is sent, before
 * a background batch export gets its turn). With `waitUntil` (Vercel/Cloudflare-style: a
 * function that keeps the invocation alive for a promise handed to it without the caller
 * awaiting it), the flush is handed off instead of awaited inline, so the response is not
 * delayed by it. Never throws: `work`'s own rejection still propagates, but a flush failure or
 * timeout never does.
 */
export async function flushAfter<T>(work: Promise<T>, waitUntil?: (p: Promise<unknown>) => void): Promise<T> {
  // `getActiveFlush` is set by startMonitoring (index.ts); importing it directly here would be a
  // circular import (index.ts also imports this file), so it is injected via setActiveFlush.
  try {
    return await work;
  } finally {
    const flush = activeFlush;
    if (flush) {
      const p = flush().catch(() => undefined);
      if (waitUntil) waitUntil(p);
      else await p;
    }
  }
}

/** Set by startMonitoring (index.ts) to the current handle's flush(); cleared on shutdown. */
let activeFlush: (() => Promise<unknown>) | undefined;

export function setActiveFlush(flush: (() => Promise<unknown>) | undefined): void {
  activeFlush = flush;
}
