// Builds a Worker-under-test with esbuild (Task 5 brief: "building the Worker under test with
// the package's own build or esbuild") and runs it under Miniflare's Node API -- real workerd,
// not a Node approximation of it. `platform: "node"` + `conditions: ["workerd", "worker",
// "browser"]` is deliberate: esbuild then leaves `node:*` specifiers (pulled in by
// `@sentry/cloudflare`/`@sentry/vercel-edge`'s own dependency tree, and by tracer.ts's own static
// `import { AsyncLocalStorage } from "node:async_hooks"` -- controller ruling R14) unresolved
// rather than erroring, exactly the shape workerd's own `nodejs_compat` flag expects to satisfy at
// runtime. A plain static specifier resolves fine under Miniflare's `script: <string>` form, no
// real file on disk needed (confirmed directly before writing the real tests: see the task
// report) -- unlike a *computed* `import()` specifier, which Miniflare's `script` mode refuses to
// resolve at all (a constraint this package no longer relies on avoiding, per R14).

import * as esbuild from "esbuild";
import { Miniflare, type MiniflareOptions } from "miniflare";

/** The newest compatibility date the pinned workerd build (miniflare 4.20260730.0) supports;
 *  kept as one constant so every test file agrees on it. */
export const COMPATIBILITY_DATE = "2026-08-06";

export async function buildWorker(fixturePath: string): Promise<string> {
  const result = await esbuild.build({
    entryPoints: [fixturePath],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    conditions: ["workerd", "worker", "browser"],
    target: "es2022",
  });
  const output = result.outputFiles[0];
  if (!output) throw new Error(`esbuild produced no output for ${fixturePath}`);
  return output.text;
}

export interface TestWorker {
  mf: Miniflare;
  // Miniflare's own `dispatchFetch` returns its own `Response` type (from `undici`'s/workerd's
  // bindings, not the DOM lib this repo's `tsconfig.json` otherwise uses); callers only ever read
  // `.status`/`.text()`/`.headers`, which both shapes provide identically, so this stays loose on
  // purpose rather than fighting the two libraries' structurally-similar-but-not-assignable types.
  dispatchFetch: Miniflare["dispatchFetch"];
  dispose(): Promise<void>;
}

export async function startTestWorker(
  fixturePath: string,
  bindings: Record<string, string>,
  options: Partial<MiniflareOptions> = {},
): Promise<TestWorker> {
  const script = await buildWorker(fixturePath);
  const mf = new Miniflare({
    modules: true,
    script,
    compatibilityDate: COMPATIBILITY_DATE,
    compatibilityFlags: ["nodejs_compat"],
    bindings,
    ...options,
  });
  // Miniflare boots workerd lazily on the first dispatch; forcing it here keeps setup errors out
  // of the first real assertion in a test.
  await mf.ready;
  return {
    mf,
    dispatchFetch: (url, init) => mf.dispatchFetch(url, init),
    dispose: () => mf.dispose(),
  };
}
