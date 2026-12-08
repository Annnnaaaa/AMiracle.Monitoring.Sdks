// A Worker whose handler catches its own error internally and returns its own 500 Response
// (never throwing past its own `fetch`): used by withMonitoring.test.ts to prove `withMonitoring`
// passes a handler's own response through unchanged, regardless of its status code.

import { withMonitoring } from "../../../src/edge.js";

export default withMonitoring<Record<string, string | undefined>>({
  async fetch(_request, _env, _ctx) {
    return new Response("app's own 500 body", { status: 500 });
  },
});
