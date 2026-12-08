// Port of sdks/dotnet/AMiracle.Monitoring.AspNetCore/OptionsResolver.cs.
//
// No I/O here (spec, Task 1 ruling R1): this module must run in browsers and edge runtimes.
// A bad setting is a warning and a safe default, never a throw (global constraints): telemetry
// must never stop an app from starting.

export interface Settings {
  app: string;
  env: string;
  release: string;
  ingestKey?: string;
  ingestEndpoint?: URL;
  sentryDsn?: string;
  umamiWebsiteId?: string;
  umamiUrl?: URL;
  /** 0..1, default 1. */
  traceSampleRatio: number;
  /** default true. */
  enabled: boolean;
  /** 100..30000, default 2000. */
  exportTimeoutMs: number;
  /** hosts traceparent may be sent to, default []. */
  tracePropagation: string[];
  warnings: string[];
}

/**
 * `defaultApp` plays the role of .NET's `applicationName` parameter: a fallback used only
 * when AMIRACLE_APP is absent, kebab-cased the same way (ruling R1). It is not a Settings
 * field, so it is not itself a default for anything else here.
 */
export type SettingsOverrides = Partial<Settings> & { defaultApp?: string };

const DEFAULT_EXPORT_TIMEOUT_MS = 2000;
const MIN_EXPORT_TIMEOUT_MS = 100;
const MAX_EXPORT_TIMEOUT_MS = 30_000;

export function resolveSettings(source: Record<string, string | undefined>, overrides: SettingsOverrides = {}): Settings {
  const warnings: string[] = [];
  const get = (name: string): string | undefined => nonEmpty(source[name]);

  const s: Settings = {
    app: get("AMIRACLE_APP") ?? kebab(overrides.defaultApp ?? ""),
    env: get("AMIRACLE_ENV") ?? "",
    release: get("AMIRACLE_RELEASE") ?? "",
    ingestKey: get("AMIRACLE_INGEST_KEY"),
    // Declared here (as undefined, same as the other optional fields above) even though they
    // are only ever given a real value below: applyOverrides' `key in s` guard (its way of
    // rejecting non-Settings keys like `defaultApp`) would otherwise see these two as absent
    // and silently drop a code-level override of either one whenever its environment variable
    // is not set -- exactly the case a Node/edge entry point hits every time it calls
    // resolveSettings with an endpoint or DSN of its own.
    ingestEndpoint: undefined,
    umamiUrl: undefined,
    sentryDsn: get("SENTRY_DSN"),
    umamiWebsiteId: get("AMIRACLE_UMAMI_WEBSITE_ID"),
    traceSampleRatio: 1,
    enabled: true,
    exportTimeoutMs: DEFAULT_EXPORT_TIMEOUT_MS,
    tracePropagation: parseHostList(get("AMIRACLE_TRACE_PROPAGATION")),
    warnings,
  };

  const endpoint = get("AMIRACLE_INGEST_ENDPOINT");
  if (endpoint !== undefined) {
    const parsed = tryParseAbsoluteUrl(endpoint);
    if (parsed) s.ingestEndpoint = parsed;
    else warnings.push(`AMIRACLE_INGEST_ENDPOINT '${redact(endpoint)}' is not an absolute URL; telemetry is not exported`);
  }

  const umamiUrl = get("AMIRACLE_UMAMI_URL");
  if (umamiUrl !== undefined) {
    const parsed = tryParseAbsoluteUrl(umamiUrl);
    if (parsed) s.umamiUrl = parsed;
    else warnings.push(`AMIRACLE_UMAMI_URL '${redact(umamiUrl)}' is not an absolute URL; analytics is not exported`);
  }

  const ratio = get("AMIRACLE_TRACE_SAMPLE_RATIO");
  if (ratio !== undefined) {
    const parsed = parseStrictFloat(ratio);
    if (parsed !== undefined) s.traceSampleRatio = parsed;
    else warnings.push(`AMIRACLE_TRACE_SAMPLE_RATIO '${ratio}' is not a number (use a dot, e.g. 0.5); sampling every trace`);
  }

  const enabled = get("AMIRACLE_ENABLED");
  if (enabled !== undefined) {
    const parsed = parseBool(enabled);
    if (parsed !== undefined) s.enabled = parsed;
    else warnings.push(`AMIRACLE_ENABLED '${enabled}' is not true/false/1/0/yes/no; leaving monitoring on`);
  }

  applyOverrides(s, overrides);
  validate(s, warnings);
  return s;
}

/** Code-level settings (the JS equivalent of .NET's `configure` callback) win over the
 *  environment, applied after it — the same order OptionsResolver uses. */
function applyOverrides(s: Settings, overrides: SettingsOverrides): void {
  for (const key of Object.keys(overrides) as (keyof Settings)[]) {
    if (key === "warnings" || !(key in s)) continue;
    const value = overrides[key];
    if (value !== undefined) (s as unknown as Record<string, unknown>)[key] = value;
  }
}

/** Checks the final values, including overrides, and repairs or switches off what is wrong. */
function validate(s: Settings, warnings: string[]): void {
  if (s.traceSampleRatio < 0 || s.traceSampleRatio > 1 || Number.isNaN(s.traceSampleRatio)) {
    warnings.push(`TraceSampleRatio ${s.traceSampleRatio} is outside 0..1; sampling every trace`);
    s.traceSampleRatio = 1;
  }
  if (s.exportTimeoutMs < MIN_EXPORT_TIMEOUT_MS || s.exportTimeoutMs > MAX_EXPORT_TIMEOUT_MS) {
    warnings.push(`ExportTimeoutMs ${s.exportTimeoutMs} is outside ${MIN_EXPORT_TIMEOUT_MS}..${MAX_EXPORT_TIMEOUT_MS} ms; using ${DEFAULT_EXPORT_TIMEOUT_MS}`);
    s.exportTimeoutMs = DEFAULT_EXPORT_TIMEOUT_MS;
  }
  if (!s.app || s.app.trim() === "") s.app = "unknown-app";
  if (!s.env || s.env.trim() === "") s.env = "unknown";

  if (s.ingestEndpoint) {
    const uri = s.ingestEndpoint;
    const hasAuth = uri.username !== "" || uri.password !== "";
    if (uri.protocol !== "http:" && uri.protocol !== "https:") {
      warnings.push(`IngestEndpoint '${redact(uri.toString())}' must be an absolute http(s) URL with no user name, password or query; telemetry is not exported`);
      s.ingestEndpoint = undefined;
    } else if (uri.search !== "" || uri.hash !== "" || hasAuth) {
      warnings.push(`IngestEndpoint '${redact(uri.toString())}' must be an absolute http(s) URL with no user name, password or query; telemetry is not exported`);
      s.ingestEndpoint = undefined;
    } else if (!s.ingestKey && !isLoopback(uri)) {
      // No key means inert (spec): a key that failed to arrive must not turn into anonymous
      // traffic the gate refuses. Keyless export is for local tools only.
      warnings.push("AMIRACLE_INGEST_ENDPOINT is set to a non-local address but AMIRACLE_INGEST_KEY is not; telemetry is not exported");
      s.ingestEndpoint = undefined;
    }
  }

  if (s.sentryDsn) {
    const normalized = normalizeDsn(s.sentryDsn);
    if (normalized === undefined) {
      warnings.push("SENTRY_DSN is not a valid DSN (https://<key>@<host>/<project>); exceptions are not reported");
      s.sentryDsn = undefined;
    } else {
      s.sentryDsn = normalized;
    }
  }
}

export function isLoopback(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost") return true;
  if (host === "::1") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  return false;
}

/** The DSN in the shape the error SDK accepts, or undefined. Port of OptionsResolver.NormalizeDsn:
 *  a trailing slash (a common paste error) is removed; the public key and project id must be present. */
export function normalizeDsn(dsn: string): string | undefined {
  const trimmed = dsn.trim().replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  const publicKey = u.username;
  const path = u.pathname.replace(/^\/+|\/+$/g, "");
  const project = path.slice(path.lastIndexOf("/") + 1);
  if (publicKey.length === 0 || project.length === 0 || u.search !== "" || u.hash !== "") return undefined;
  return trimmed;
}

/** Text for a log line: a URL's user name and password replaced. */
function redact(value: string): string {
  const at = value.indexOf("@");
  const scheme = value.indexOf("://");
  if (at > 0 && scheme > 0 && at > scheme) return value.slice(0, scheme + 3) + "****" + value.slice(at);
  return value;
}

function tryParseAbsoluteUrl(value: string): URL | undefined {
  try {
    const u = new URL(value);
    return u;
  } catch {
    return undefined;
  }
}

function parseBool(value: string): boolean | undefined {
  switch (value.trim().toLowerCase()) {
    case "true":
    case "1":
    case "yes":
    case "on":
      return true;
    case "false":
    case "0":
    case "no":
    case "off":
      return false;
    default:
      return undefined;
  }
}

/** Strict float parse (invariant culture: '.' only), unlike Number()/parseFloat() which accept
 *  trailing garbage ("0,5" would otherwise silently become 0). */
function parseStrictFloat(value: string): number | undefined {
  const trimmed = value.trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isNaN(n) ? undefined : n;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function parseHostList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
}

/** "Contoso.Orders.Api" becomes "contoso-orders-api", the registry's slug form. */
export function kebab(name: string): string {
  let out = "";
  for (const ch of name) {
    if (/^[a-zA-Z0-9]$/.test(ch)) out += ch.toLowerCase();
    else if (out.length > 0 && out[out.length - 1] !== "-") out += "-";
  }
  return out.replace(/^-+|-+$/g, "");
}
