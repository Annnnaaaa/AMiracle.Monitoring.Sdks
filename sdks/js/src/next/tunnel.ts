// `@annnnaaaa/monitoring/next/tunnel`: re-exports the Next.js App Router adapter (GET for `/_m/c`,
// POST for every other kind), kept at its own entry point so `next/server`'s types are only pulled
// in when this specific import is used.

export { GET, POST, createTunnelRoute, type NextTunnelRouteContext } from "../tunnel/next.js";
