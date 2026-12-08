// The Worker-under-test for withMonitoring.test.ts. Bundled by test/support/edge-worker.ts and
// run under real workerd (Miniflare), not imported directly by any Vitest file -- it exercises
// `../../../src/edge.ts` (this package's own `./edge` entry) exactly as a deployed Worker would.

import { withMonitoring } from "../../../src/edge.js";

interface Env {
  ALLOWED_TARGET?: string;
  BLOCKED_TARGET?: string;
  SLOW_TARGET?: string;
  PARALLEL_TARGET_A?: string;
  PARALLEL_TARGET_B?: string;
  [key: string]: string | undefined;
}

export default withMonitoring<Env>({
  async fetch(request, env, _ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/throw") {
      throw new Error("boom from worker");
    }

    if (url.pathname === "/outbound") {
      if (env.ALLOWED_TARGET) await fetch(env.ALLOWED_TARGET);
      if (env.BLOCKED_TARGET) await fetch(env.BLOCKED_TARGET);
      return new Response("done");
    }

    // Used by the "overlapping requests" test: awaits a slow upstream, carrying `who` through so
    // two concurrent dispatches can be told apart on the receiver side.
    if (url.pathname === "/overlap") {
      const who = url.searchParams.get("who") ?? "unknown";
      if (env.SLOW_TARGET) await fetch(`${env.SLOW_TARGET}?who=${who}`);
      return new Response(`done-${who}`);
    }

    // Used by the "Promise.all of two fetches" test: both must be parented to this request's own
    // server span, as siblings of each other, not one nested under the other.
    if (url.pathname === "/parallel") {
      if (env.PARALLEL_TARGET_A && env.PARALLEL_TARGET_B) {
        await Promise.all([fetch(env.PARALLEL_TARGET_A), fetch(env.PARALLEL_TARGET_B)]);
      }
      return new Response("done");
    }

    return new Response("ok");
  },
});
