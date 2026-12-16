// Next.js calls this once per runtime at server start (Node runtime before any route module
// loads -- see src/next/index.ts's own comment for why that ordering matters for plain-ESM
// http/pino/winston instrumentation).
export { register } from "@a-miracle/monitoring/next";
