// What a replay may show (spec §3 "Masking", anti-goal 1). rrweb 2.0.1 masks text nodes and input
// values, but has no attribute masking, so every event is rewritten here before it leaves the
// recorder: text nodes, attributes and input values of the snapshot and of every later mutation
// alike, and every URL through the SDK's anonymizer (with the replay hash rule). URLs in CSS too:
// stylesheet CSS keeps them anonymized, element-level CSS (inline styles, often a user's photo) has
// them replaced with `none`. Attributes are an allowlist: known structural ones pass, URLs are
// anonymized, ids and the references and URL fragments that name them become per-page tokens, and
// every other attribute is masked. This pass is the authority; rrweb's own masking options are a
// first line, not relied on. No setting can turn any of it off.
//
// The only way to show text is `data-amiracle-unmask` in app code: the marked element's own direct
// text nodes and its own `aria-label` and `title`. Never its descendants (each must be marked
// itself), never `placeholder`, `value` or `data-*`, and never inside an input or a contenteditable.

import type { RrwebEvent } from "./pieces.js";

export const UNMASK_ATTRIBUTE = "data-amiracle-unmask";

/** Blocked always: an empty box of the same size (personal photos, avatars, media, frames). */
export const BLOCKED_SELECTOR = 'img, picture, video, audio, svg image, canvas, iframe, object, embed, input[type="image" i]';

/** Every non-space character becomes `*`, so masked text keeps its length and layout. */
export const maskText = (text: string): string => text.replace(/\S/g, "*");

const INPUT_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT", "OPTION", "OPTGROUP", "DATALIST"]);
const EDITABLE = '[contenteditable]:not([contenteditable="false"])';

/** Whether this element's own text, `aria-label` and `title` may show. */
export function showsOwnText(el: Element | null | undefined): boolean {
  if (!el || typeof el.hasAttribute !== "function" || !el.hasAttribute(UNMASK_ATTRIBUTE)) return false;
  if (INPUT_TAGS.has(el.tagName.toUpperCase())) return false;
  try {
    return el.closest(EDITABLE) === null;
  } catch {
    return false;
  }
}

/** A text node's content: CSS inside `<style>` stays (it styles the replay) with its URLs
 *  anonymized; everything else is masked unless its parent element is marked. */
export function maskTextContent(text: string, parent: Node | null | undefined, anonymize: Anonymize): string {
  const el = parent && parent.nodeType === 1 ? (parent as Element) : null;
  if (el && el.tagName.toUpperCase() === "STYLE") return maskStylesheetCss(text, anonymize);
  return showsOwnText(el) ? text : maskText(text);
}

// Attributes are an allowlist (ruling R-r): an attribute not named here is masked, whatever it is
// (custom elements' `heading`, `datetime`, `name`, `content` outside <meta>, ...).
const URL_ATTRIBUTES = new Set(["href", "src", "rr_src", "rr_dataurl", "action", "formaction", "xlink:href", "poster", "cite", "background", "data", "longdesc", "ping"]);
const OWN_TEXT_ATTRIBUTES = new Set(["aria-label", "title"]);
/** Pass as written: structural tokens replays style and lay out by. */
const STRUCTURAL = new Set(["class", "type", "role", "rel", "dir", "lang", "as", "media", "http-equiv", "rr_open_mode", "rr_mediastate"]);
/** Pass when a number or a CSS length (`120px`, `50%`); masked otherwise. */
const NUMERIC = new Set([
  "tabindex", "width", "height", "colspan", "rowspan", "span", "cols", "rows", "size", "start", "maxlength", "minlength",
  "rr_width", "rr_height", "rr_scrollleft", "rr_scrolltop",
  "aria-level", "aria-valuenow", "aria-valuemin", "aria-valuemax", "aria-setsize", "aria-posinset",
  "aria-colcount", "aria-colindex", "aria-colspan", "aria-rowcount", "aria-rowindex", "aria-rowspan",
]);
const NUMBER = /^-?\d+(\.\d+)?(px|%|em|rem)?$/i;
/** Boolean attributes: presence is what counts, so they pass when empty, their own name or true/false. */
const BOOLEAN = new Set([
  "hidden", "disabled", "checked", "selected", "readonly", "required", "open", "multiple", "inert", "reversed", "novalidate",
  "autofocus", "controls", "muted", "loop", "autoplay", "playsinline", "contenteditable", "draggable", "spellcheck",
]);
// ARIA states whose values are fixed tokens; replay styles often hang on them ([aria-expanded=true]).
const ARIA_STATES = new Set([
  "aria-hidden", "aria-expanded", "aria-selected", "aria-checked", "aria-pressed", "aria-disabled", "aria-current", "aria-busy",
  "aria-modal", "aria-invalid", "aria-haspopup", "aria-live", "aria-atomic", "aria-required", "aria-readonly", "aria-multiselectable",
  "aria-multiline", "aria-orientation", "aria-sort", "aria-autocomplete", "aria-grabbed", "aria-relevant",
]);
const ARIA_TOKEN = /^(true|false|mixed|undefined|page|step|location|date|time|menu|listbox|tree|grid|dialog|polite|assertive|off|horizontal|vertical|ascending|descending|none|other|inline|list|both|additions|removals|text|all)$/;
/** Attributes that name other elements by id: each id becomes its reference token, so they still line up. */
const REFERENCES = new Set([
  "id", "for", "headers", "list", "form", "aria-labelledby", "aria-describedby", "aria-controls", "aria-owns", "aria-activedescendant",
  "aria-flowto", "aria-details", "aria-errormessage", "popovertarget", "usemap",
]);

// SVG drawing (icons): pass only values shaped like numbers, path data, colours or fixed tokens.
const SVG_NUMBERS = new Set([
  "viewbox", "points", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "dx", "dy", "offset",
  "stroke-width", "stroke-dasharray", "stroke-dashoffset", "stroke-miterlimit", "opacity", "fill-opacity", "stroke-opacity", "stop-opacity",
]);
const SVG_NUMBER_VALUE = /^[\d\s,.+\-eE%]*$/;
const SVG_PATH_VALUE = /^[\d\s,.+\-eEMmLlHhVvCcSsQqTtAaZz]*$/;
const SVG_PAINT = new Set(["fill", "stroke", "stop-color", "color", "flood-color", "lighting-color"]);
const SVG_PAINT_VALUE = /^(#[0-9a-f]{3,8}|none|currentcolor|transparent|inherit|(rgba?|hsla?)\([\d\s,.%/+\-]*\))$/i;
const SVG_TOKENS: Record<string, RegExp> = {
  "fill-rule": /^(nonzero|evenodd|inherit)$/,
  "clip-rule": /^(nonzero|evenodd|inherit)$/,
  "stroke-linecap": /^(butt|round|square|inherit)$/,
  "stroke-linejoin": /^(miter|round|bevel|arcs|miter-clip|inherit)$/,
  "preserveaspectratio": /^(none|x(min|mid|max)y(min|mid|max))(\s+(meet|slice))?$/i,
  "xmlns": /^http:\/\/www\.w3\.org\/(2000\/svg|1999\/xhtml|1998\/Math\/MathML)$/,
  "xmlns:xlink": /^http:\/\/www\.w3\.org\/1999\/xlink$/,
  "transform": /^(\s*(matrix|translate|scale|rotate|skewx|skewy)\([\d\s,.+\-eE]*\)\s*,?)*$/i,
  "version": /^\d+(\.\d+)?$/,
};

/** An SVG drawing attribute, or undefined when `attr` is none. `url(#id)` paints point at a reference token. */
function maskSvgAttribute(attr: string, value: string): string | undefined {
  const v = value.trim();
  if (SVG_NUMBERS.has(attr)) return SVG_NUMBER_VALUE.test(v) ? value : maskText(value);
  if (attr === "d") return SVG_PATH_VALUE.test(v) && /\d/.test(v) ? value : maskText(value);
  if (SVG_PAINT.has(attr) || attr === "clip-path" || attr === "mask" || attr === "filter" || attr.startsWith("marker")) {
    const ref = /^url\(\s*["']?#([^"')]*)["']?\s*\)$/i.exec(v);
    if (ref) return `url(#${referenceToken(ref[1]!)})`;
    return SVG_PAINT.has(attr) && SVG_PAINT_VALUE.test(v) ? value : v === "none" ? value : maskText(value);
  }
  const token = SVG_TOKENS[attr];
  if (token) return token.test(v) ? value : maskText(value);
  return undefined;
}

// A per-page salt: the same id gives the same token on this page (references line up), but a token
// cannot be looked up from a list of likely ids, and two page loads give different tokens.
const SALT = Math.floor(Math.random() * 0x100000000) >>> 0;

/**
 * The stable token for an id or a URL fragment on this page (ruling R-r): `m` and the FNV-1a hash
 * of the value, so `id="my-private-thought"` and `href="#my-private-thought"` give the same token
 * and neither shows the words.
 */
export function referenceToken(value: string): string {
  let h = (0x811c9dc5 ^ SALT) >>> 0;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `m${h.toString(16).padStart(8, "0")}`;
}

const tokenList = (value: string): string =>
  value
    .split(/(\s+)/)
    .map((part) => (part === "" || /^\s+$/.test(part) ? part : referenceToken(part.replace(/^#/, ""))))
    .join("");

export type Anonymize = (url: string) => string;

/**
 * A URL's hash, for replay only (the shared anonymizer keeps hashes for analytics): anything from a
 * `?` is dropped, a hash that carries values (`=` or `&`, as OAuth fragments do) becomes a bare `#`,
 * and the rest becomes the fragment's reference token (ruling R-r: anchors slugged from a heading's
 * text must not show it), the same token as the element whose id it names.
 */
export function anonymizeHash(hash: string): string {
  const h = hash.replace(/^#/, "").split("?")[0]!;
  if (h === "" || /[=&]/.test(h)) return "#";
  let id = h;
  try {
    id = decodeURIComponent(h);
  } catch {
    // keep it as written
  }
  return `#${referenceToken(id)}`;
}

/** A URL in a replay: the SDK's anonymizer, then the replay hash rule. A non-web URL (mailto:,
 *  tel:, data:, javascript:) is dropped. */
export function anonymizeReplayUrl(value: string, anonymize: Anonymize): string {
  const trimmed = value.trim();
  if (trimmed === "") return value;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:/i.test(trimmed)) return "";
  const at = trimmed.indexOf("#");
  const base = at === -1 ? trimmed : trimmed.slice(0, at);
  try {
    let out = base === "" ? "" : anonymize(base);
    const own = out.indexOf("#");
    if (own !== -1) out = out.slice(0, own);
    return at === -1 ? out : out + anonymizeHash(trimmed.slice(at));
  } catch {
    return "";
  }
}

const anonymizeSrcset = (value: string, anonymize: Anonymize): string =>
  value
    .split(",")
    .map((candidate) => {
      const [url = "", ...descriptor] = candidate.trim().split(/\s+/);
      return [anonymizeReplayUrl(url, anonymize), ...descriptor].join(" ");
    })
    .join(", ");

/** Rewrites each `url(...)`, `image-set(...)` and `-webkit-image-set(...)` call in CSS (quotes and
 *  nested parentheses respected). */
function rewriteCssCalls(css: string, rewrite: (name: string, inner: string) => string): string {
  const call = /(-webkit-image-set|image-set|url)\(/gi;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = call.exec(css))) {
    const start = m.index;
    if (start > 0 && /[\w-]/.test(css[start - 1]!)) continue; // part of a longer name
    let i = call.lastIndex;
    let depth = 1;
    let quote = "";
    for (; i < css.length && depth > 0; i++) {
      const c = css[i];
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    const inner = css.slice(call.lastIndex, depth === 0 ? i - 1 : i);
    out += css.slice(last, start) + rewrite(m[1]!.toLowerCase(), inner);
    last = i;
    call.lastIndex = i;
  }
  return out + css.slice(last);
}

const unquote = (s: string): string => {
  const t = s.trim();
  return t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0] ? t.slice(1, -1) : t;
};
const cssString = (url: string): string => `"${url.replace(/["\\\n\r]/g, (c) => encodeURIComponent(c))}"`;

/** Stylesheet CSS (`<style>` text, inlined sheets, CSSOM rules): every URL through the anonymizer. */
export function maskStylesheetCss(css: string, anonymize: Anonymize): string {
  const anon = (raw: string) => cssString(anonymizeReplayUrl(unquote(raw), anonymize));
  const rewrite = (name: string, inner: string): string =>
    name === "url"
      ? `url(${anon(inner)})`
      : `${name}(${rewriteCssCalls(inner, rewrite).replace(/"[^"]*"|'[^']*'/g, (q) => anon(q))})`;
  return rewriteCssCalls(css, rewrite).replace(/@import\s+("[^"]*"|'[^']*')/gi, (_all, q: string) => `@import ${anon(q)}`);
}

/** Element-level CSS (style attributes, style changes): inline styles often carry a user's photo
 *  or avatar, so every URL is replaced with `none`. */
export const maskElementCss = (css: string): string => rewriteCssCalls(css, () => "none");

/** A `style` change in a mutation: a string, or rrweb's diff of property -> value | [value, priority] | false. */
function maskStyleValue(value: unknown): unknown {
  if (typeof value === "string") return maskElementCss(value);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [prop, v] of Object.entries(value as Record<string, unknown>)) {
    out[prop] = typeof v === "string" ? maskElementCss(v) : Array.isArray(v) ? v.map((x, i) => (i === 0 && typeof x === "string" ? maskElementCss(x) : x)) : v;
  }
  return out;
}

/** One attribute value as it may be recorded. `el` is the live element, for the unmask rule. */
export function maskAttribute(_tagName: string, name: string, value: string, el: Element | null | undefined, anonymize: Anonymize): string {
  const attr = name.toLowerCase();
  if (URL_ATTRIBUTES.has(attr)) return anonymizeReplayUrl(value, anonymize);
  if (attr === "srcset" || attr === "imagesrcset") return anonymizeSrcset(value, anonymize);
  if (attr === "style") return maskElementCss(value);
  if (attr === "_csstext") return maskStylesheetCss(value, anonymize); // rrweb's inlined <link>/<style> sheet
  if (REFERENCES.has(attr)) return tokenList(value);
  if (OWN_TEXT_ATTRIBUTES.has(attr)) return showsOwnText(el) ? value : maskText(value);
  if (STRUCTURAL.has(attr)) return value;
  if (NUMERIC.has(attr)) return NUMBER.test(value.trim()) ? value : maskText(value);
  if (BOOLEAN.has(attr)) return /^(|true|false|plaintext-only)$/i.test(value) || value.toLowerCase() === attr ? value : maskText(value);
  if (ARIA_STATES.has(attr)) return ARIA_TOKEN.test(value) ? value : maskText(value);
  return maskSvgAttribute(attr, value) ?? maskText(value); // everything else: allowlist, not denylist
}

/** Finds the live DOM node behind a serialized node id (rrweb's record mirror). */
export type NodeLookup = (id: number) => Node | null;

interface SerializedNode {
  type: number;
  id?: number;
  tagName?: string;
  attributes?: Record<string, unknown>;
  childNodes?: SerializedNode[];
  textContent?: string;
  [key: string]: unknown;
}

// rrweb-snapshot's NodeType: Document 0, DocumentType 1, Element 2, Text 3, CDATA 4, Comment 5.
function maskNode(node: SerializedNode, parent: Node | null, lookup: NodeLookup, anonymize: Anonymize): SerializedNode {
  const live = typeof node.id === "number" ? lookup(node.id) : null;
  const out: SerializedNode = { ...node };
  if (node.type === 2 && node.attributes) {
    const attributes: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(node.attributes)) {
      attributes[name] = typeof value === "string" ? maskAttribute(node.tagName ?? "", name, value, live as Element | null, anonymize) : value;
    }
    out.attributes = attributes;
  }
  if (node.type === 3 && typeof node.textContent === "string") {
    out.textContent = maskTextContent(node.textContent, live ? live.parentNode : parent, anonymize);
  }
  if ((node.type === 4 || node.type === 5) && typeof node.textContent === "string") out.textContent = maskText(node.textContent);
  if (node.childNodes) out.childNodes = node.childNodes.map((child) => maskNode(child, live, lookup, anonymize));
  return out;
}

interface MutationData {
  source: 0;
  texts?: { id: number; value: string | null }[];
  attributes?: { id: number; attributes: Record<string, unknown> }[];
  adds?: { parentId: number; node: SerializedNode; [key: string]: unknown }[];
  isAttachIframe?: true;
  [key: string]: unknown;
}

/** Whether a live node belongs to the recorded page (not to an iframe's document). */
const inPage = (node: Node | null, page: Document): boolean => node !== null && (node.nodeType === 9 ? node === page : node.ownerDocument === page);

/**
 * Returns the event as it may be recorded (a copy; rrweb's own objects are left alone), or null
 * when nothing of it may be: iframes are blocked, so a frame's document (rrweb's `isAttachIframe`)
 * and every change inside one is dropped.
 */
export function maskEvent(event: RrwebEvent, lookup: NodeLookup, anonymize: Anonymize, page: Document = document): RrwebEvent | null {
  const data = event.data as Record<string, unknown> | undefined;
  if (!data) return event;
  switch (event.type) {
    case 2: // FullSnapshot
      return { ...event, data: { ...data, node: maskNode(data.node as SerializedNode, null, lookup, anonymize) } };
    case 4: // Meta
      return { ...event, data: { ...data, href: typeof data.href === "string" ? anonymizeReplayUrl(data.href, anonymize) : "" } };
    case 3: {
      // IncrementalSnapshot
      if (data.source === 0) {
        const m = data as MutationData;
        if (m.isAttachIframe) return null;
        return {
          ...event,
          data: {
            ...m,
            texts: (m.texts ?? []).flatMap((t) => {
              const node = lookup(t.id);
              if (!inPage(node, page)) return [];
              return [{ ...t, value: typeof t.value === "string" ? maskTextContent(t.value, node!.parentNode, anonymize) : t.value }];
            }),
            attributes: (m.attributes ?? []).flatMap((a) => {
              const el = lookup(a.id) as Element | null;
              if (!inPage(el, page)) return [];
              const attributes: Record<string, unknown> = {};
              for (const [name, value] of Object.entries(a.attributes)) {
                attributes[name] =
                  name.toLowerCase() === "style" ? maskStyleValue(value) : typeof value === "string" ? maskAttribute(el!.tagName, name, value, el, anonymize) : value;
              }
              return [{ ...a, attributes }];
            }),
            adds: (m.adds ?? []).flatMap((add) => {
              const parent = lookup(add.parentId);
              if (add.node.type === 0 || !inPage(parent, page)) return [];
              return [{ ...add, node: maskNode(add.node, parent, lookup, anonymize) }];
            }),
          },
        };
      }
      if (data.source === 5) return { ...event, data: { ...data, text: typeof data.text === "string" ? maskText(data.text) : data.text } }; // Input
      const sheet = (css: unknown) => (typeof css === "string" ? maskStylesheetCss(css, anonymize) : css);
      if (data.source === 8) {
        // StyleSheetRule (CSSOM insertRule, replace, replaceSync)
        const adds = data.adds as { rule: unknown }[] | undefined;
        return { ...event, data: { ...data, ...(adds ? { adds: adds.map((a) => ({ ...a, rule: sheet(a.rule) })) } : {}), ...("replace" in data ? { replace: sheet(data.replace) } : {}), ...("replaceSync" in data ? { replaceSync: sheet(data.replaceSync) } : {}) } };
      }
      if (data.source === 13) {
        // StyleDeclaration (a CSSOM rule's style.setProperty): element-level, like a style attribute
        const set = data.set as { value?: unknown } | undefined;
        return set ? { ...event, data: { ...data, set: { ...set, value: typeof set.value === "string" ? maskElementCss(set.value) : set.value } } } : event;
      }
      if (data.source === 15) {
        // AdoptedStyleSheet
        const styles = data.styles as { rules?: { rule: unknown }[] }[] | undefined;
        return styles ? { ...event, data: { ...data, styles: styles.map((st) => ({ ...st, rules: (st.rules ?? []).map((r) => ({ ...r, rule: sheet(r.rule) })) })) } } : event;
      }
      return event;
    }
    default:
      return event;
  }
}
