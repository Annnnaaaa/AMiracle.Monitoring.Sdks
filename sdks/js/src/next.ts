// `@a-miracle/monitoring/next`: `register()` (for `instrumentation.ts`) and `withAMiracle` (for
// `next.config.ts`'s source-map upload). See src/next/index.ts for the implementation; this file
// only re-exports it, the same pattern as src/edge.ts and src/tunnel.ts (one root file per
// package.json "exports" subpath). The Next.js tunnel adapter is its own entry point,
// `@a-miracle/monitoring/next/tunnel` (src/next/tunnel.ts), kept separate for the same reason
// src/tunnel.ts gives: importing it should not require resolving `next/server`'s types unless
// that entry is actually used.

export * from "./next/index.js";
