// A plain Worker, deliberately NOT wrapped in `withMonitoring`: the baseline for the "a thrown
// error produces exactly the same outcome as an unwrapped worker" test in withMonitoring.test.ts.

export default {
  async fetch(_request: Request, _env: unknown, _ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    throw new Error("boom from worker");
  },
};
