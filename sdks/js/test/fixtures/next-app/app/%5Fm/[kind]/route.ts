// The tunnel route, at the literal folder name "%5Fm" (Next.js's own escape for a route segment
// that starts with "_" -- a bare "_m" folder is treated as a private folder and excluded from
// routing). Task 6's test posts to /_m/a and expects this to answer and forward -- confirming the
// %5F escape actually works on Next.js 16 (spec open item).
//
// A bare re-export, under both builders (Task 6 review, finding 4): `NextTunnelRouteContext`'s
// public `params` type is now exactly `Promise<{kind:string}>` (src/tunnel/next.ts), which
// satisfies Next.js 16's own generated route type-checking (`.next/types/.../route.ts`, enforced
// under `--webpack`) -- an earlier version of this file needed a locally-narrower-typed wrapper
// to pass that check; it no longer does.
export { POST } from "@a-miracle/monitoring/next/tunnel";
