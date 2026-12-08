// splitIntoPieces: every piece fits Umami's limits (200 events, 1,000,000 bytes of JSON) and the
// tunnel's (under 256 KB gzipped), and an event bigger than one piece becomes Umami's
// `umami:rrweb-event-fragment` events that its viewer joins back (spec §4, Review Focus 2).
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { MAX_PIECE_BYTES, MAX_PIECE_EVENTS, MAX_PIECE_GZIP_BYTES } from "../../../src/browser/replay/piece.js";
import { FRAGMENT_TYPE, splitIntoPieces, type RrwebEvent } from "../../../src/browser/replay/pieces.js";

// The body sendPiece builds for the tunnel (and, with the website id, for direct mode).
const body = (events: RrwebEvent[]) => JSON.stringify({ type: "record", payload: { website: "00000000-0000-0000-0000-000000000000", events, timestamp: 1_800_000_000 } });
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

function expectWithinLimits(pieces: RrwebEvent[][]): void {
  for (const piece of pieces) {
    expect(piece.length).toBeGreaterThan(0);
    expect(piece.length).toBeLessThanOrEqual(MAX_PIECE_EVENTS);
    const json = body(piece);
    expect(bytes(json)).toBeLessThanOrEqual(MAX_PIECE_BYTES);
    expect(gzipSync(json).length).toBeLessThan(MAX_PIECE_GZIP_BYTES);
  }
}

/** Umami 3.4's restoreReplayEventFragments (src/lib/replay.ts at v3.4.0), reduced. */
function restore(events: RrwebEvent[]): RrwebEvent[] {
  const out: RrwebEvent[] = [];
  const pending = new Map<string, { total: number; values: Map<number, string> }>();
  for (const e of events) {
    if (e.type !== FRAGMENT_TYPE) {
      out.push(e);
      continue;
    }
    const { id, index, total, value } = e.data as { id: string; index: number; total: number; value: string };
    expect(Number.isInteger(index) && Number.isInteger(total) && index >= 0 && index < total).toBe(true);
    const group = pending.get(id) ?? { total, values: new Map() };
    pending.set(id, group);
    group.values.set(index, value);
    if (group.values.size === group.total) {
      pending.delete(id);
      let joined = "";
      for (let i = 0; i < total; i++) joined += group.values.get(i);
      out.push(JSON.parse(joined));
    }
  }
  expect(pending.size).toBe(0);
  return out;
}

const mouse = (i: number): RrwebEvent => ({ type: 3, timestamp: 1000 + i, data: { source: 1, positions: [{ x: i, y: i, id: 5, timeOffset: 0 }] } });

describe("splitIntoPieces", () => {
  it("nothing in, nothing out", () => {
    expect(splitIntoPieces([])).toEqual([]);
  });

  it("at most 200 events a piece, in order", () => {
    const events = Array.from({ length: 450 }, (_, i) => mouse(i));
    const pieces = splitIntoPieces(events);
    expect(pieces.map((p) => p.length)).toEqual([200, 200, 50]);
    expect(pieces.flat()).toEqual(events);
    expectWithinLimits(pieces);
  });

  it("incompressible events still fit under 256 KB gzipped", () => {
    const events = Array.from({ length: 40 }, (_, i) => ({ type: 3, timestamp: i, data: { source: 8, adds: [{ rule: randomBytes(30_000).toString("base64") }] } }));
    const pieces = splitIntoPieces(events);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.flat()).toEqual(events);
    expectWithinLimits(pieces);
  });

  it("a 3 MB full snapshot becomes fragments in Umami's format that join back to the original", () => {
    const entries = Array.from({ length: 20_000 }, (_, i) => ({
      type: 2,
      tagName: "li",
      attributes: { class: "entry" },
      childNodes: [{ type: 3, textContent: `${"*".repeat(120)} é\u{1F600} "${i}"\n`, id: i * 2 + 11 }],
      id: i * 2 + 10,
    }));
    const snapshot: RrwebEvent = { type: 2, timestamp: 5000, data: { node: { type: 0, childNodes: [{ type: 2, tagName: "ul", attributes: {}, childNodes: entries, id: 2 }], id: 1 }, initialOffset: { left: 0, top: 0 } } };
    expect(bytes(JSON.stringify(snapshot))).toBeGreaterThan(3_000_000);
    const events = [{ type: 4, timestamp: 4999, data: { href: "https://a.example/", width: 1, height: 1 } }, snapshot, mouse(1)];

    const pieces = splitIntoPieces(events);
    expectWithinLimits(pieces);
    const fragments = pieces.flat().filter((e) => e.type === FRAGMENT_TYPE);
    expect(fragments.length).toBeGreaterThan(3);
    for (const f of fragments) expect(f.timestamp).toBe(5000);
    expect(restore(pieces.flat())).toEqual(events);
  });

  it("fragments never split a surrogate pair", () => {
    const event: RrwebEvent = { type: 3, timestamp: 1, data: { text: "\u{1F600}".repeat(400_000) } };
    const pieces = splitIntoPieces([event]);
    expectWithinLimits(pieces);
    for (const f of pieces.flat()) {
      const value = (f.data as { value: string }).value;
      expect(/[\uD800-\uDBFF]$/.test(value)).toBe(false);
    }
    expect(restore(pieces.flat())).toEqual([event]);
  });
});
