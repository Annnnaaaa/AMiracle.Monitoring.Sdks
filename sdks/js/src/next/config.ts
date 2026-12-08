// `withAMiracle`: source maps + nothing else (brief), and nothing but a config flag at that
// (controller ruling R15, Task 6 review). The actual upload -- creating debug ids, uploading to
// GlitchTip, deleting the `.map` files afterward -- happens entirely in the builder-agnostic
// wrapper command, `amiracle-next-build` (src/cli/amiracle-next-build.ts), run as
// `amiracle-next-build` in place of `next build`. This file's only job is to turn
// `productionBrowserSourceMaps` on when that wrapper asks it to, and never to touch anything
// about the chosen bundler:
//
// - `withAMiracle` never adds a `webpack` key. The previous version of this file did (a
//   `compiler.hooks.afterEmit` plugin doing the upload itself), which broke outright under
//   Turbopack -- the default bundler since Next.js 16 -- the moment `SENTRY_AUTH_TOKEN` was set:
//   Turbopack refuses to build at all when it sees a `webpack` config key with no matching
//   `turbopack` config ("This build is using Turbopack, with a `webpack` config and no
//   `turbopack` config... this may be a mistake"). A real app (e.g. on Vercel, which defaults to
//   Turbopack) would have had its build fail outright.
// - It also previously uploaded through a hand-rolled HTTP client speaking Sentry's legacy,
//   file-at-a-time release API -- which turned out not to be what GlitchTip 6.2.6 actually
//   implements for file uploads at all (`apps/releases/api.py` has no `POST` for
//   `releases/{version}/files/`, only `GET`/`DELETE`); GlitchTip speaks the newer chunk-upload +
//   artifact-bundle-assemble protocol instead (`apps/files/api.py`, `apps/sourcecode/api.py`).
//   `amiracle-next-build` now shells out to the real, pinned `@sentry/cli` binary for exactly
//   this reason -- it already speaks that protocol, confirmed against a mock server (this task's
//   report) and against the fixture's own receiver (test/next/fixture.test.ts).
//
// `AMIRACLE_SOURCEMAPS=1` is the one signal this file reads, set by `amiracle-next-build` in the
// child `next build`'s own environment (never by an app directly) -- `withAMiracle` has no
// `SENTRY_*`/`AMIRACLE_RELEASE` awareness of its own any more; whether to actually run the
// upload, and whether the required settings are present to do so, is entirely the wrapper
// command's decision, made before `next build` even starts.

import type { NextConfig } from "next";
// `next` is an optional peer dependency (package.json) -- fine to import its types directly here
// (unlike src/next/tunnel.ts's `next/server`), since this whole entry point (register() included)
// is already Next.js-specific; there is no "use withAMiracle without Next.js" case to protect.

export function withAMiracle(nextConfig: NextConfig): NextConfig {
  if (process.env["AMIRACLE_SOURCEMAPS"] !== "1") return nextConfig; // inert without the wrapper (global constraints)
  return { ...nextConfig, productionBrowserSourceMaps: true };
}
