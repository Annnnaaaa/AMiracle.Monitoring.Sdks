// `.ts` on purpose (controller ruling R16, Task 6 review): Next transpiles a `.ts` config and
// then loads it with a plain `require()` (next/dist/server/config.js's next-config-ts step),
// which needs a "require" export condition -- `@annnnaaaa/monitoring`'s "./next" subpath now
// declares one (dist/next.cjs, built alongside the ESM dist/next.js by tsup.config.ts), so this
// import resolves through it. Proves the condition actually works, rather than sidestepping the
// whole question with `.mjs` the way an earlier version of this fixture did.
import { withAMiracle } from "@annnnaaaa/monitoring/next";

// Minimal fixture config (brief Task 6): withAMiracle only flips `productionBrowserSourceMaps`
// on when `AMIRACLE_SOURCEMAPS=1` (set by `amiracle-next-build`, never by this file) -- the test
// for "unchanged apart from that one flag" starts from this same object, and this config never
// adds a `webpack` key itself either, so both Turbopack (the default) and `--webpack` work
// unmodified.
//
// No `: NextConfig` annotation on `baseConfig`: this fixture's own `node_modules/next` and
// `@annnnaaaa/monitoring`'s own (sdks/js's `node_modules/next`, which `dist/next.d.ts`/`next.cjs`'s
// types were built against) are two separately-installed copies of the exact same version --
// TypeScript still treats their deeply-nested `NextConfigComplete`/generated-native enum types as
// distinct nominal identities, so an object explicitly typed as "the fixture's own `NextConfig`"
// fails to type-check as an argument to a function expecting "`@annnnaaaa/monitoring`'s own
// `NextConfig`". A plain, uninferred `{}` has no such nominal tie to either package and is
// trivially assignable to both (every `NextConfig` field is optional).
//
// `AMIRACLE_TEST_FIXTURE_DIST_DIR`: only ever set by test/next/fixture.test.ts's own "custom
// distDir" case (controller ruling R17, finding 3) -- a plain `next build`/`amiracle-next-build`
// run never sets it, so this is a no-op (the default `distDir`, `.next`) for every other test.
const baseConfig = {
  ...(process.env.AMIRACLE_TEST_FIXTURE_DIST_DIR ? { distDir: process.env.AMIRACLE_TEST_FIXTURE_DIST_DIR } : {}),
};

export default withAMiracle(baseConfig);
