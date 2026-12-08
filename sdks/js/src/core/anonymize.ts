// URLs anonymized before anything leaves the browser (global constraints): UUIDs and numeric
// IDs of 6+ digits become ":id" path segments; query values are dropped except the allow-list
// (default "lang"); the hash is kept (it never reaches the server, and route state often lives
// there). No .NET equivalent to port from: this is a browser SDK concern (plan Task 4/8).

export interface AnonymizeOptions {
  /** Query keys to keep as-is. Default: ["lang"]. */
  allowQuery?: string[];
  /** Applied to the anonymized URL string, after the built-in rules. */
  extra?: (url: string) => string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_NUMBER = /^\d{6,}$/;

export function anonymizeUrl(url: string, opts: AnonymizeOptions = {}): string {
  const allowQuery = opts.allowQuery ?? ["lang"];
  const isAbsolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(url);
  const parsed = new URL(url, isAbsolute ? undefined : "http://placeholder.invalid");

  const path = parsed.pathname
    .split("/")
    .map((segment) => (UUID.test(segment) || LONG_NUMBER.test(segment) ? ":id" : segment))
    .join("/");

  const kept = new URLSearchParams();
  for (const [key, value] of parsed.searchParams) {
    if (allowQuery.includes(key)) kept.append(key, value);
  }
  const query = kept.toString();

  let result = isAbsolute ? `${parsed.protocol}//${parsed.host}${path}` : path;
  if (query) result += `?${query}`;
  if (parsed.hash) result += parsed.hash;

  return opts.extra ? opts.extra(result) : result;
}
