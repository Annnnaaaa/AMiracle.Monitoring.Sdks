// @vitest-environment happy-dom
// The masked recorder, through real rrweb serialization (spec §3 "Masking", anti-goal 1): a page
// plants a distinct string in every place user text can live, and none of them may appear in any
// emitted event, in the first snapshot or in the mutations after it (Review Focus 1).
import nodeConsole from "node:console";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { anonymizeUrl } from "../../../src/core/anonymize.js";
import { maskAttribute, referenceToken } from "../../../src/browser/replay/mask.js";
import { recordMasked, type MaskedRecorder } from "../../../src/browser/replay/masked.js";
import type { RrwebEvent } from "../../../src/browser/replay/pieces.js";
import { prepareRrwebEnvironment } from "./rrweb-env.js";

const UUID = "0b0e4c1e-8d39-4a5f-9a0b-3f5c2c1d9e10";

// Every planted string, by where it lives. None may ever be emitted.
const SECRETS = {
  title: "Qtitleelement",
  meta: "Qmetacontent",
  text: "Qtextnode",
  input: "Qinputvalue",
  placeholder: "Qplaceholder",
  textarea: "Qtextareatext",
  editable: "Qcontenteditable",
  titleAttr: "Qtitleattr",
  ariaLabel: "Qarialabel",
  ariaDescription: "Qariadescription",
  data: "Qdataattr",
  valueAttr: "Qbuttonvalue",
  imgSrc: "Qimgsrc",
  imgAlt: "Qimgalt",
  hidden: "Qhiddenbyhide",
  query: "Qquerysecret",
  metaQuery: "Qpagequery",
  unmaskChild: "Qunmaskchild",
  unmaskPlaceholder: "Qunmaskplaceholder",
  unmaskData: "Qunmaskdata",
  unmaskInput: "Qunmaskinput",
  unmaskEditable: "Qunmaskeditable",
  svgImage: "Qsvgimage",
  video: "Qvideosrc",
  iframe: "Qiframesrc",
  label: "Qoptionlabel",
  option: "Qoptiontext",
  comment: "Qhtmlcomment",
  inlineStyle: "Qinlinestyle",
  styleBlock: "Qstyleblock",
  styleImport: "Qstyleimport",
  download: "Qdownloadname",
  summary: "Qtablesummary",
  abbr: "Qthabbr",
  inputImage: "Qinputimage",
  picture: "Qpicturesrc",
  // after the first snapshot (Review Focus 1). The ones whose masked form is looked for below have
  // lengths 21..29, each used by no other string, so another string's mask cannot stand in for it.
  laterText: "Qlatertextxxxxxxxxxxx", // 21
  laterAria: "Qlaterariaxxxxxxxxxxxx", // 22
  laterTitle: "Qlatertitlexxxxxxxxxxxx", // 23
  laterPlaceholder: "Qlaterplaceholder",
  laterData: "Qlaterdata",
  typedEditable: "Qtypededitable",
  typedInput: "Qtypedinput",
  listItem: "Qlistitemxxxxxxxxxxxxxxx", // 24
  laterUnmaskChild: "Qlaterunmaskchildxxxxxxxx", // 25
  laterQuery: "Qlaterquery",
  laterAlt: "Qlateraltxxxxxxxxxxxxxxxxx", // 26
  laterValue: "Qlatervaluexxxxxxxxxxxxxxxx", // 27
  laterAriaDescription: "Qlaterariadescxxxxxxxxxxxxxx", // 28
  laterMeta: "Qlatermetaxxxxxxxxxxxxxxxxxxx", // 29
  laterSetProperty: "Qlatersetproperty",
  laterInsertRule: "Qlaterinsertrule",
  laterDeclaration: "Qlaterdeclaration",
} as const;

const PAGE = `
<html><head>
  <title>${SECRETS.title}</title>
  <meta id="meta" name="description" content="${SECRETS.meta}">
  <style id="sheet">@import "/css/${UUID}/a.css?v=${SECRETS.styleImport}";
.bg { background: url(/bg/${UUID}/x.png?sig=${SECRETS.styleBlock}) }</style>
</head><body>
  <p id="text">${SECRETS.text}</p>
  <input id="input" value="${SECRETS.input}" placeholder="${SECRETS.placeholder}">
  <textarea id="textarea">${SECRETS.textarea}</textarea>
  <div id="editable" contenteditable="true">${SECRETS.editable}</div>
  <span id="attrs" title="${SECRETS.titleAttr}" aria-label="${SECRETS.ariaLabel}" aria-description="${SECRETS.ariaDescription}" data-note="${SECRETS.data}" aria-expanded="true">x</span>
  <button id="button" value="${SECRETS.valueAttr}">go</button>
  <img id="img" src="/photos/${SECRETS.imgSrc}.jpg" alt="${SECRETS.imgAlt}">
  <div id="hidden" class="private">${SECRETS.hidden}</div>
  <a id="link" href="/notes/${UUID}?token=${SECRETS.query}&lang=en">open</a>
  <svg id="svg"><image href="/a/${SECRETS.svgImage}.png" width="10" height="10"></image></svg>
  <video id="video" src="/v/${SECRETS.video}.mp4"></video>
  <iframe id="iframe" src="/f/${SECRETS.iframe}"></iframe>
  <select id="select"><option label="${SECRETS.label}">${SECRETS.option}</option></select>
  <!-- ${SECRETS.comment} -->
  <nav id="nav" data-amiracle-unmask aria-label="Main navigation" title="Site menu" data-x="${SECRETS.unmaskData}" placeholder="${SECRETS.unmaskPlaceholder}">Home<span id="navchild">${SECRETS.unmaskChild}</span></nav>
  <input id="unmaskinput" data-amiracle-unmask value="${SECRETS.unmaskInput}">
  <div contenteditable="true"><p id="unmaskeditable" data-amiracle-unmask>${SECRETS.unmaskEditable}</p></div>
  <ul id="list"></ul>
  <div id="styled" style="background-image: url(/avatars/${SECRETS.inlineStyle}.jpg); color: red">s</div>
  <a id="download" href="/f.pdf" download="${SECRETS.download}">d</a>
  <table summary="${SECRETS.summary}"><tr><th abbr="${SECRETS.abbr}">h</th></tr></table>
  <input type="image" src="/i/${SECRETS.inputImage}.png">
  <picture><source srcset="/p/${SECRETS.picture}.webp"><img src="/p/x.jpg"></picture>
  <canvas></canvas>
</body></html>`;

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("recordMasked", () => {
  let events: RrwebEvent[];
  let recorder: MaskedRecorder | undefined;
  const json = () => JSON.stringify(events);
  const start = (hide: string[] = [".private"]) => {
    recorder = recordMasked({ hide, anonymize: (url) => anonymizeUrl(url) }, (batch) => events.push(...batch));
  };
  const nodes = () => {
    const all: Record<string, unknown>[] = [];
    const walk = (n: Record<string, unknown>) => {
      all.push(n);
      for (const c of (n.childNodes as Record<string, unknown>[] | undefined) ?? []) walk(c);
    };
    for (const e of events) {
      if (e.type === 2) walk((e.data as { node: Record<string, unknown> }).node);
      if (e.type === 3 && (e.data as { source: number }).source === 0) for (const a of (e.data as { adds: { node: Record<string, unknown> }[] }).adds) walk(a.node);
    }
    return all;
  };
  // Ids are recorded as their reference tokens (ruling R-r).
  const byId = (id: string) => nodes().find((n) => (n.attributes as Record<string, string> | undefined)?.id === referenceToken(id));

  beforeAll(prepareRrwebEnvironment);
  beforeEach(() => {
    events = [];
    // rrweb looks for untainted DOM accessors in a blank iframe (happy-dom's are not "native code");
    // happy-dom, which loads no iframe pages here, reports each one to Node's console. Only that
    // report is silenced. (Iframe pages stay off: rrweb would then take its MutationObserver from
    // the iframe's window, which happy-dom does not let observe this document.)
    const error = nodeConsole.error.bind(nodeConsole);
    vi.spyOn(nodeConsole, "error").mockImplementation((...args: unknown[]) => {
      if (!String(args[0]).includes("Iframe page loading is disabled")) error(...args);
    });
    window.history.pushState(null, "", `/notes/123456?q=${SECRETS.metaQuery}`);
    document.open();
    document.write(PAGE);
    document.close();
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, right: 120, bottom: 80, width: 120, height: 80, toJSON: () => ({}) } as DOMRect);
  });
  afterEach(() => {
    recorder?.stop();
    recorder = undefined;
    vi.restoreAllMocks();
  });

  it("emits a Meta event and a full snapshot", () => {
    start();
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining([4, 2]));
  });

  it("no planted string appears in the snapshot or in any later mutation", async () => {
    start();
    await tick();

    // Review Focus 1: text that appears after the first snapshot.
    document.getElementById("text")!.textContent = SECRETS.laterText;
    const attrs = document.getElementById("attrs")!;
    attrs.setAttribute("aria-label", SECRETS.laterAria);
    attrs.setAttribute("title", SECRETS.laterTitle);
    attrs.setAttribute("data-other", SECRETS.laterData);
    document.getElementById("input")!.setAttribute("placeholder", SECRETS.laterPlaceholder);
    const editable = document.getElementById("editable")!;
    (editable.firstChild as Text).appendData(SECRETS.typedEditable);
    editable.appendChild(document.createTextNode(` ${SECRETS.typedEditable}`));
    const input = document.getElementById("input") as HTMLInputElement;
    input.value = SECRETS.typedInput;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const li = document.createElement("li");
    li.innerHTML = `<a href="/entries/${UUID}?q=${SECRETS.laterQuery}">${SECRETS.listItem}</a>`;
    document.getElementById("list")!.appendChild(li);
    const child = document.createElement("b");
    child.textContent = SECRETS.laterUnmaskChild;
    document.getElementById("nav")!.appendChild(child);
    attrs.setAttribute("alt", SECRETS.laterAlt);
    attrs.setAttribute("aria-description", SECRETS.laterAriaDescription);
    document.getElementById("button")!.setAttribute("value", SECRETS.laterValue);
    document.getElementById("meta")!.setAttribute("content", SECRETS.laterMeta);
    // CSS after the snapshot: an inline style change, a CSSOM rule and a CSSOM declaration.
    document.getElementById("styled")!.style.setProperty("background-image", `url(/later/${SECRETS.laterSetProperty}.png)`);
    const sheet = (document.getElementById("sheet") as HTMLStyleElement).sheet!;
    sheet.insertRule(`.z { background: url(/r/${UUID}/y.png?k=${SECRETS.laterInsertRule}) }`, sheet.cssRules.length);
    (sheet.cssRules[sheet.cssRules.length - 1] as CSSStyleRule).style.setProperty("background-image", `url(/d/${SECRETS.laterDeclaration}.png)`);
    await tick();

    const out = json();
    for (const [where, secret] of Object.entries(SECRETS)) expect(out, `${where} leaked`).not.toContain(secret);
    // The later changes were recorded (masked), so the check above is not vacuous.
    const mutations = events.filter((e) => e.type === 3 && (e.data as { source: number }).source === 0);
    expect(mutations.length).toBeGreaterThan(0);
    expect(events.some((e) => e.type === 3 && (e.data as { source: number; text?: string }).source === 5 && (e.data as { text: string }).text === "*".repeat(SECRETS.typedInput.length))).toBe(true);
    const checked = [SECRETS.laterText, SECRETS.laterAria, SECRETS.laterTitle, SECRETS.listItem, SECRETS.laterUnmaskChild, SECRETS.laterAlt, SECRETS.laterValue, SECRETS.laterAriaDescription, SECRETS.laterMeta];
    for (const later of checked) {
      expect(Object.values(SECRETS).filter((other) => other.length === later.length), `${later}: length shared`).toEqual([later]);
      expect(JSON.stringify(mutations)).toContain(`"${"*".repeat(later.length)}"`);
    }
    // CSS: stylesheet URLs are anonymized, element-level ones become `none` (ruling R-i).
    const source = (n: number) => JSON.stringify(events.filter((e) => e.type === 3 && (e.data as { source: number }).source === n));
    expect(out).toContain('/bg/:id/x.png\\"');
    expect(out).toContain('@import \\"/css/:id/a.css\\"');
    expect(source(8)).toContain('/r/:id/y.png\\"');
    expect(source(13)).toContain("none");
    expect(JSON.stringify(mutations)).toMatch(/background-image[^}]*none/);
  });

  it("an inline style keeps its look but not its URL", () => {
    start();
    const styled = byId("styled") as { attributes: Record<string, string> };
    expect(styled.attributes.style).toBe("background-image: none; color: red");
  });

  it("masked text keeps its length", () => {
    start();
    const p = byId("text") as { childNodes: { textContent: string }[] };
    expect(p.childNodes[0]!.textContent).toBe("*".repeat(SECRETS.text.length));
  });

  it("a data-amiracle-unmask element shows only its own text, aria-label and title", async () => {
    start();
    const nav = byId("nav") as { attributes: Record<string, string>; childNodes: { type: number; textContent?: string }[] };
    expect(nav.childNodes[0]!.textContent).toBe("Home");
    expect(nav.attributes["aria-label"]).toBe("Main navigation");
    expect(nav.attributes.title).toBe("Site menu");

    // the same rule for mutations
    const navEl = document.getElementById("nav")!;
    (navEl.firstChild as Text).data = "Settings";
    navEl.setAttribute("aria-label", "Primary");
    navEl.setAttribute("title", "Account menu");
    await tick();
    const out = json();
    expect(out).toContain("Settings");
    expect(out).toContain("Primary");
    expect(out).toContain("Account menu");
  });

  it("blocked elements are empty boxes of the same size", () => {
    start();
    for (const tag of ["img", "div", "video", "iframe", "picture", "canvas", "image", "input"]) {
      const node = nodes().find((n) => (n.attributes as Record<string, string> | undefined)?.rr_width !== undefined && n.tagName === tag);
      expect(node, tag).toBeDefined();
      expect(node!.attributes).toMatchObject({ rr_width: "120px", rr_height: "80px" });
      expect(node!.childNodes ?? []).toEqual([]);
    }
  });

  it("URLs are anonymized: the page's href, link hrefs, and ones added later", async () => {
    start();
    const meta = events.find((e) => e.type === 4) as { data: { href: string } };
    expect(meta.data.href).toBe(`${window.location.origin}/notes/:id`);
    const link = byId("link") as { attributes: Record<string, string> };
    expect(link.attributes.href).toBe(`${window.location.origin}/notes/:id?lang=en`);

    const a = document.createElement("a");
    a.href = `/x/${UUID}?k=v`;
    document.body.appendChild(a);
    a.setAttribute("href", `/y/9876543?k=v`);
    await tick();
    const out = json();
    expect(out).not.toContain(UUID);
    expect(out).not.toContain("9876543");
    expect(out).toContain(`${window.location.origin}/y/:id`);
  });

  it("a hash becomes its reference token; values in a hash are dropped (rulings R-j, R-r)", async () => {
    window.history.pushState(null, "", "/app#/user/1234567");
    document.body.innerHTML = `
      <a id="h1" href="/app#/notes/${UUID}">1</a>
      <a id="h2" href="/app#/user/1234567?tab=Qhashquery">2</a>
      <a id="h3" href="/cb#access_token=Qoauthtoken&y=z">3</a>
      <a id="h4" href="/doc#Qsectionslug">4</a>`;
    start();
    const href = (id: string) => (byId(id) as { attributes: Record<string, string> }).attributes.href;
    const origin = window.location.origin;
    expect((events.find((e) => e.type === 4) as { data: { href: string } }).data.href).toBe(`${origin}/app#${referenceToken("/user/1234567")}`);
    expect(href("h1")).toBe(`${origin}/app#${referenceToken(`/notes/${UUID}`)}`);
    expect(href("h2")).toBe(`${origin}/app#${referenceToken("/user/1234567")}`);
    expect(href("h3")).toBe(`${origin}/cb#`);
    expect(href("h4")).toBe(`${origin}/doc#${referenceToken("Qsectionslug")}`);
    const out = json();
    for (const secret of [UUID, "1234567", "Qhashquery", "Qoauthtoken", "Qsectionslug"]) expect(out).not.toContain(secret);
  });

  it("attributes are an allowlist: unknown ones are masked, ids and their references become equal tokens (ruling R-r)", async () => {
    document.body.innerHTML = `
      <my-card id="card" heading="Qcustomheading" help-text="Qcustomhelptext" supporting-text="Qsupportingtext" class="card open" aria-expanded="true">c</my-card>
      <input id="named" name="Qinputname">
      <time id="when" datetime="Qdatetimevalue">t</time>
      <div id="contentdiv" content="Qdivcontent">d</div>
      <h2 id="Qmyprivatethought">h</h2>
      <a id="anchor" href="#Qmyprivatethought">jump</a>
      <label id="lbl" for="Qmyprivatethought">l</label>`;
    start();
    document.getElementById("card")!.setAttribute("heading", "Qlaterheading");
    document.getElementById("contentdiv")!.setAttribute("data-later", "Qlaterdataattr");
    await tick();

    const out = json();
    for (const secret of ["Qcustomheading", "Qcustomhelptext", "Qsupportingtext", "Qinputname", "Qdatetimevalue", "Qdivcontent", "Qmyprivatethought", "Qlaterheading", "Qlaterdataattr"]) {
      expect(out, secret).not.toContain(secret);
    }
    const attrs = (id: string) => (byId(id) as { attributes: Record<string, string> }).attributes;
    expect(attrs("card")).toMatchObject({ heading: "*".repeat("Qcustomheading".length), class: "card open", "aria-expanded": "true" });
    expect(attrs("named").name).toBe("*".repeat("Qinputname".length));
    expect(attrs("when").datetime).toBe("*".repeat("Qdatetimevalue".length));
    expect(attrs("contentdiv").content).toBe("*".repeat("Qdivcontent".length));
    const token = referenceToken("Qmyprivatethought");
    expect(byId("Qmyprivatethought")).toBeDefined();
    expect(attrs("anchor").href!.endsWith(`#${token}`)).toBe(true); // rrweb records it as an absolute URL
    expect(attrs("lbl").for).toBe(token);
    expect(out).toContain(`"${"*".repeat("Qlaterheading".length)}"`);
  });

  it("the allowlist keeps structure the player needs: numbers, booleans, rrweb's own attributes, icon drawing", () => {
    const m = (tag: string, name: string, value: string) => maskAttribute(tag, name, value, null, (u) => anonymizeUrl(u));
    expect(m("td", "colspan", "2")).toBe("2");
    expect(m("td", "colspan", "Qnotanumber")).toBe("***********");
    expect(m("img", "rr_width", "120px")).toBe("120px");
    expect(m("dialog", "rr_open_mode", "modal")).toBe("modal");
    expect(m("img", "rr_dataURL", "data:image/png;base64,AAAA")).toBe("");
    expect(m("input", "disabled", "")).toBe("");
    expect(m("input", "disabled", "Qbooleantext")).toBe("************");
    expect(m("div", "aria-level", "3")).toBe("3");
    expect(m("div", "aria-valuetext", "Qvaluetext")).toBe("**********");
    expect(m("path", "d", "M0 0L10 10z")).toBe("M0 0L10 10z");
    expect(m("svg", "viewBox", "0 0 24 24")).toBe("0 0 24 24");
    expect(m("svg", "xmlns", "http://www.w3.org/2000/svg")).toBe("http://www.w3.org/2000/svg");
    expect(m("path", "fill", "currentColor")).toBe("currentColor");
    expect(m("path", "fill", "url(#Qgradient)")).toBe(`url(#${referenceToken("Qgradient")})`);
    expect(m("linearGradient", "id", "Qgradient")).toBe(referenceToken("Qgradient"));
    expect(m("div", "aria-labelledby", "a b")).toBe(`${referenceToken("a")} ${referenceToken("b")}`);
    expect(m("use", "xlink:href", "#Qicon")).toBe(`#${referenceToken("Qicon")}`);
    expect(m("text", "x", "Qword")).toBe("*****");
  });

  it("text directly inside a shadow root is masked too (rrweb's own text masking skips it: it has no parent element)", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    host.attachShadow({ mode: "open" }).appendChild(document.createTextNode("Qshadowsnapshot"));
    start();
    host.shadowRoot!.appendChild(document.createTextNode("Qshadowlater"));
    await tick();
    const out = json();
    expect(out).toContain(`"${"*".repeat("Qshadowsnapshot".length)}"`);
    expect(out).not.toContain("Qshadowsnapshot");
    expect(out).not.toContain("Qshadowlater");
  });

  it("an invalid hide selector records nothing (it could not be honoured)", () => {
    start(["[[nope"]);
    expect(events).toEqual([]);
  });

  it("a snapshot over 10 MB stops the recorder instead of emitting it (Review Focus 2)", async () => {
    document.getElementById("text")!.textContent = "x".repeat(10_500_000);
    start();
    expect(events.some((e) => e.type === 2)).toBe(false);
    document.getElementById("text")!.textContent = "small";
    await tick();
    expect(events.some((e) => e.type === 3)).toBe(false);
    recorder!.checkout();
    expect(events.some((e) => e.type === 2)).toBe(false);
  });

  it("only full snapshots are stringified for the 10 MB check; other events are estimated (ruling R-t)", async () => {
    const sizes: { type: unknown; bytes: number }[] = [];
    recorder = recordMasked({ hide: [".private"], anonymize: (url) => anonymizeUrl(url) }, (batch, bytes) => {
      events.push(...batch);
      sizes.push({ type: batch[0]!.type, bytes });
    });
    await tick();
    const stringify = vi.spyOn(JSON, "stringify");
    document.getElementById("text")!.textContent = "later";
    await tick();
    const stringified = () => stringify.mock.calls.filter((c) => typeof c[0] === "object" && c[0] !== null && "timestamp" in (c[0] as object)).map((c) => (c[0] as RrwebEvent).type);
    expect(events.some((e) => e.type === 3)).toBe(true);
    expect(stringified()).toEqual([]);
    recorder!.checkout();
    expect(stringified()).toEqual([2]);
    stringify.mockRestore();
    expect(sizes.every((s) => s.bytes > 0)).toBe(true);
    const snapshot = events.find((e) => e.type === 2)!;
    expect(sizes.find((s) => s.type === 2)!.bytes).toBe(new TextEncoder().encode(JSON.stringify(snapshot)).length);
  });

  it("stop() is prompt and idempotent; checkout() takes a new full snapshot", async () => {
    start();
    const before = events.filter((e) => e.type === 2).length;
    recorder!.checkout();
    expect(events.filter((e) => e.type === 2).length).toBe(before + 1);
    recorder!.stop();
    recorder!.stop();
    const count = events.length;
    document.getElementById("text")!.textContent = "changed";
    recorder!.checkout();
    await tick();
    expect(events.length).toBe(count);
  });
});
