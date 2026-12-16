// `@a-miracle/monitoring/tunnel`: the framework-agnostic tunnel core plus the Express and
// Cloudflare Workers adapters. The Next.js adapter is `@a-miracle/monitoring/next/tunnel`
// (src/next/tunnel.ts) -- kept separate so importing it does not require this package to resolve
// `next/server`'s types unless that entry is actually used.

export * from "./tunnel/index.js";
export {
  amiracleTunnel,
  resolveExpressIp,
  type ExpressLikeHandler,
  type ExpressLikeRequest,
  type ExpressLikeResponse,
  type ExpressTunnelOptions,
} from "./tunnel/express.js";
export { handleWorkerTunnel, type WorkerExecutionContext, type WorkerTunnelOptions } from "./tunnel/worker.js";
