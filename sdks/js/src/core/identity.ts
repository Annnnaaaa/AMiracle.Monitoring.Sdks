// Resource identity attributes (global constraints): "identity attributes are app, env,
// release, plus deployment.environment.name and service.version; service.name stays
// client-owned." The server re-stamps app/env/deployment.environment.name from the ingest
// key regardless of what a client sends (the server-side Collector stamps them); this
// is what the client puts on the wire before that happens.

import type { Settings } from "./settings.js";

export function resourceAttributes(s: Settings, serviceName?: string): Record<string, string> {
  const attrs: Record<string, string> = {
    app: s.app,
    env: s.env,
    release: s.release,
    "deployment.environment.name": s.env,
    "service.version": s.release,
  };
  if (serviceName) attrs["service.name"] = serviceName;
  return attrs;
}
