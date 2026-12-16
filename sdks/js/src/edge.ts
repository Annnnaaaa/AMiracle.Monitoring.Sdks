// `@a-miracle/monitoring/edge`: Cloudflare Workers, Vercel Edge Functions and Next.js middleware.
// See src/edge/index.ts for the implementation; this file only re-exports it, the same pattern
// as src/tunnel.ts and src/next/tunnel.ts (one root file per package.json "exports" subpath).
//
// Cloudflare Workers (`withMonitoring`): add `compatibility_flags = ["nodejs_compat"]` to
// `wrangler.toml` (or the equivalent `compatibility_flags` array in `wrangler.jsonc`). This
// package's own tracer uses `node:async_hooks` for per-request trace isolation (controller ruling
// R14), and `@sentry/cloudflare` -- which `withMonitoring` always wraps a handler with, whether or
// not a `SENTRY_DSN` is configured -- imports it too; without the flag the Worker fails to start
// at all, with "No such module 'node:async_hooks'". Vercel Edge Functions and Next.js middleware
// (`startEdgeMonitoring`) need no such flag -- that runtime supports the import directly.
//
// (A fuller README lands in Task 9; this is the one line of setup this entry point needs today.)

export * from "./edge/index.js";
