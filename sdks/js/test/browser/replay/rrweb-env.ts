// happy-dom gaps that real rrweb needs filled; these are not rrweb mocks, rrweb's serialization
// runs unchanged. rrweb's polyfill reads window.DOMTokenList, which happy-dom lacks. And rrweb reads
// text through Node.prototype's own textContent getter (to dodge app patches), which in happy-dom
// returns "" for every node, where the DOM standard returns a CharacterData node's data. And
// happy-dom leaves a <style> sheet's ownerNode unset, which rrweb needs to report CSSOM changes.
export function prepareRrwebEnvironment(): void {
  const win = window as unknown as { DOMTokenList?: unknown };
  win.DOMTokenList ??= Object.getPrototypeOf(document.body.classList).constructor;
  const base = Object.getOwnPropertyDescriptor(Node.prototype, "textContent")!;
  Object.defineProperty(Node.prototype, "textContent", {
    ...base,
    get(this: Node) {
      return this instanceof CharacterData ? this.data : base.get!.call(this);
    },
  });
  const sheet = Object.getOwnPropertyDescriptor(HTMLStyleElement.prototype, "sheet")!;
  Object.defineProperty(HTMLStyleElement.prototype, "sheet", {
    ...sheet,
    get(this: HTMLStyleElement) {
      const s = sheet.get!.call(this) as CSSStyleSheet | null;
      if (s && !s.ownerNode) Object.defineProperty(s, "ownerNode", { value: this, configurable: true });
      return s;
    },
  });
}
