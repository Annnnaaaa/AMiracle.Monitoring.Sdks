// Port of sdks/dotnet/AMiracle.Monitoring.AspNetCore/Errors.cs and Pii.cs: everything that
// can carry personal data or secrets, scrubbed before it leaves the process (or the browser).
//
// JavaScript regexes have no NonBacktracking mode (global constraints: "all regexes linear-time,
// with input capped at 16 KB"). Every pattern here is translated unchanged from the .NET source,
// which was already written to avoid backtracking blow-ups (no nested quantifiers over
// overlapping alternatives); the 16 KB cap applies first regardless, and the megabyte test in
// scrub.test.ts proves the combination stays fast.

export const MASK = "****";

/** Text longer than this is cut before scrubbing. */
export const MAX_SCRUB_LENGTH = 16 * 1024;

/** Names that are credentials whatever their value (the Collector's key rule). Port of Pii.SensitiveName. */
const SENSITIVE_NAME =
  /(password|passwd|passphrase|secret|api[._-]?key|private[._-]?key|credential|connection[._-]?string|authorization|cookie)|(^|[._-])(pwd|pass|token)$|[a-z0-9]token$/i;

export function isSensitiveName(name: string): boolean {
  return name !== "{OriginalFormat}" && SENSITIVE_NAME.test(name);
}

// name=value where the name looks like a credential: query strings, "Password = x" in a rendered
// object. .NET runs this with NonBacktracking (automaton-based, guaranteed linear); JS has no such
// mode, and the unbounded "name" quantifiers on both sides of the keyword alternation are
// exponential on adversarial input otherwise (proven by the megabyte test: a run of nothing but
// "token" has no "=" anywhere, so an unbounded engine explores every split before giving up).
// Credential names and values are short in practice. {0,32} is generous for a name (longer
// than any real header or field name used in this codebase); {0,256} is generous for a value.
// A wider bound (tried at {0,80}) measured ~350 ms on the megabyte test — still "linear" in the
// big-O sense, but the constant factor from the keyword alternation overlapping the bound on
// both sides grows fast, so the bound is kept tight rather than merely finite.
const SENSITIVE_ASSIGNMENT =
  /([A-Za-z0-9_.[\]-]{0,32}(password|passwd|pwd|secret|token|api[_-]?key|apikey|auth|signature|sig)[A-Za-z0-9_.[\]-]{0,32})(\s*=\s*)([^\s&#,;}]{0,256})/gi;

// The same inside JSON: "accessToken":"value". Same bounding, same reason.
const SENSITIVE_JSON = /("[^"]{0,32}(password|passwd|pwd|secret|token|api[_-]?key|apikey|auth)[^"]{0,32}"\s*:\s*")([^"]{0,256})(")/gi;

// Unbounded, like the .NET source: a quantified class at the END of a pattern (nothing after
// it to backtrack against) cannot cause the exponential blow-up that motivates bounding
// SENSITIVE_ASSIGNMENT/SENSITIVE_JSON/EMAIL above — there's only one way to consume it, so this
// is linear regardless of length. Bounding it anyway would leave the tail of a long token or
// JWT segment unmasked in plaintext, which is worse than the perf problem it doesn't solve.
const BEARER_TOKEN = /bearer\s+[a-z0-9._~+/=-]+/gi;
const JWT = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
// Unbounded "+" before the mandatory "@" is the classic ReDoS shape: on text with no "@" at
// all (the megabyte test), an unbounded engine backs the local-part class off one character at
// a time from the full remaining length before moving to the next start position (O(n^2)).
// Real local parts and labels are short (RFC 5321: 64 and 63 octets), so bounding them is both
// safe and faithful.
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g;
const CARD = /\b(?:4\d{3}|5[1-5]\d{2}|2[2-7]\d{2}|6011|65\d{2})(?:[ -]?\d{4}){3}\b/g;
const AMEX = /\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b/g;
const INGEST_KEY = /amk_(?:srv|pub)_[A-Za-z0-9]{20,64}/g;

function maskQuery(value: string): string {
  const afterAssignment = value.replace(SENSITIVE_ASSIGNMENT, "$1$3" + MASK);
  return afterAssignment.replace(SENSITIVE_JSON, "$1" + MASK + "$4");
}

/** Masks credentials and personal data in free text: assignments, tokens, emails, cards. Port of Errors.Scrub. */
export function scrubText(text: string): string {
  if (!text) return text;
  let result = text.length > MAX_SCRUB_LENGTH ? text.slice(0, MAX_SCRUB_LENGTH) + "…[truncated]" : text;
  result = maskQuery(result);
  for (const rx of [BEARER_TOKEN, JWT, EMAIL, CARD, AMEX, INGEST_KEY]) result = result.replace(rx, MASK);
  return result;
}

// --- message templates (port of Pii.Parse / Pii.MaskRendered) -------------------------------

interface Hole {
  name: string;
}

interface Template {
  literals: string[];
  holes: Hole[];
  matcher: RegExp;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parses like Microsoft.Extensions.Logging's LogValuesFormatter: "{{" and "}}" are literal
 * braces, "{Name[,align][:format]}" is a hole, "@" and "$" prefixes are ignored. `literals`
 * has one more entry than `holes`.
 */
function parseTemplate(template: string): Template {
  const literals: string[] = [];
  const holes: Hole[] = [];
  let text = "";
  for (let i = 0; i < template.length; i++) {
    const c = template[i];
    if (c === "{" && template[i + 1] === "{") {
      text += "{";
      i++;
      continue;
    }
    if (c === "}" && template[i + 1] === "}") {
      text += "}";
      i++;
      continue;
    }
    const close = c === "{" ? template.indexOf("}", i + 1) : -1;
    if (close < 0) {
      text += c;
      continue;
    }
    const inner = template.slice(i + 1, close);
    const cutComma = inner.indexOf(",");
    const cutColon = inner.indexOf(":");
    const cut = cutComma < 0 ? cutColon : cutColon < 0 ? cutComma : Math.min(cutComma, cutColon);
    const rawName = cut < 0 ? inner : inner.slice(0, cut);
    const name = rawName.replace(/^[@$]+/, "").trim();
    literals.push(text);
    text = "";
    holes.push({ name });
    i = close;
  }
  literals.push(text);

  let pattern = "^";
  for (let i = 0; i < literals.length; i++) {
    if (i > 0) pattern += "(.*?)";
    pattern += escapeRegExp(literals[i]!);
  }
  pattern += "$";
  // "d" (hasIndices) gives each group's exact [start,end], the same precision .NET's Group.Index
  // gives: indexOf() would be wrong the moment a captured value repeats earlier in the text.
  return { literals, holes, matcher: new RegExp(pattern, "sd") };
}

/**
 * Finds the values of credential-named placeholders inside text rendered from the template,
 * and masks them. Returns the masked text and the values found (3+ characters is not required
 * here; that filter belongs to Pii.MaskValues, not ported — Task 1 needs only MaskRendered).
 * Port of Pii.MaskRendered.
 */
export function maskTemplate(template: string, rendered: string): { text: string; secrets: string[] } {
  const t = parseTemplate(template);
  if (!t.holes.some((h) => isSensitiveName(h.name)) || rendered.length > MAX_SCRUB_LENGTH) {
    return { text: rendered, secrets: [] };
  }
  const m = t.matcher.exec(rendered) as (RegExpExecArray & { indices: Array<[number, number] | undefined> }) | null;
  if (!m || !m.indices) return { text: rendered, secrets: [] };

  const secrets: string[] = [];
  let out = "";
  let at = 0;
  for (let i = 0; i < t.holes.length; i++) {
    if (!isSensitiveName(t.holes[i]!.name)) continue;
    const range = m.indices[i + 1];
    if (!range) continue;
    const [start, end] = range;
    out += rendered.slice(at, start) + MASK;
    if (end > start) secrets.push(rendered.slice(start, end));
    at = end;
  }
  out += rendered.slice(at);
  return { text: out, secrets };
}
