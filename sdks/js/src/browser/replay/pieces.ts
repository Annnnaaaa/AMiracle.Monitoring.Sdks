// Splitting recorded events into Umami-sized pieces (spec §4 "Pieces"). Umami takes at most 200
// events and 1,000,000 bytes of JSON per /api/record request; the tunnel takes under 256 KB after
// gzip. Gzip cannot be measured synchronously, and incompressible JSON grows by a few bytes under
// gzip, so a piece is bounded by its JSON size instead: at most PIECE_JSON_BYTES, which keeps even
// an incompressible piece under the tunnel's cap. An event too big for one piece becomes Umami's
// own `umami:rrweb-event-fragment` events (src/lib/replay.ts at v3.4.0), one per piece, which its
// viewer joins back in index order and parses.

import { MAX_PIECE_EVENTS, MAX_PIECE_GZIP_BYTES } from "./piece.js";

/** An rrweb event (or an Umami fragment of one), as it is sent. */
export interface RrwebEvent {
  type: number | string;
  timestamp: number;
  data?: unknown;
  [key: string]: unknown;
}

export const FRAGMENT_TYPE = "umami:rrweb-event-fragment";

/** The JSON of a whole request body: the events plus sendPiece's envelope. */
export const PIECE_JSON_BYTES = MAX_PIECE_GZIP_BYTES - 2048;
/** Room for `{"type":"record","payload":{"website":"<uuid>","events":[...],"timestamp":N}}`. */
const ENVELOPE_BYTES = 256;
const EVENTS_BYTES = PIECE_JSON_BYTES - ENVELOPE_BYTES;

/** UTF-8 length of a string, without encoding it (a lone surrogate counts as its 3-byte U+FFFD). */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;

const fragment = (id: string, index: number, total: number, timestamp: number, value: string): RrwebEvent => ({
  type: FRAGMENT_TYPE,
  timestamp,
  data: { id, index, total, value },
});

/** One event's JSON cut into fragments that each fill at most one piece. */
function fragmentsOf(event: RrwebEvent, json: string): RrwebEvent[] {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const timestamp = Number.isFinite(event.timestamp) ? event.timestamp : Date.now();
  // The fragment's own JSON around an empty value, with index and total at their widest.
  const room = EVENTS_BYTES - utf8Length(JSON.stringify(fragment(id, 999_999, 999_999, timestamp, "")));
  const values: string[] = [];
  let start = 0;
  while (start < json.length) {
    let end = Math.min(json.length, start + room);
    for (;;) {
      // Never end on half of a surrogate pair: each fragment's value must stay valid text.
      if (end < json.length && isHighSurrogate(json.charCodeAt(end - 1))) end--;
      if (end <= start) end = Math.min(json.length, start + 2);
      const size = utf8Length(JSON.stringify(json.slice(start, end)));
      if (size <= room || end - start <= 2) break;
      end = start + Math.max(1, Math.floor(((end - start) * room) / size) - 1);
    }
    values.push(json.slice(start, end));
    start = end;
  }
  return values.map((value, index) => fragment(id, index, values.length, timestamp, value));
}

/**
 * Splits events, in order, into pieces sendPiece always accepts: at most 200 events, at most
 * PIECE_JSON_BYTES of JSON with the envelope (so at most 1,000,000 bytes, and under 256 KB
 * gzipped). An event bigger than a piece is sent as Umami fragments, each alone in its piece.
 */
export function splitIntoPieces(events: readonly RrwebEvent[]): RrwebEvent[][] {
  const pieces: RrwebEvent[][] = [];
  let current: RrwebEvent[] = [];
  let size = 2; // the brackets of the events array

  const flush = () => {
    if (current.length > 0) pieces.push(current);
    current = [];
    size = 2;
  };

  for (const event of events) {
    const json = JSON.stringify(event);
    const bytes = utf8Length(json);
    if (2 + bytes > EVENTS_BYTES) {
      flush();
      for (const f of fragmentsOf(event, json)) pieces.push([f]);
      continue;
    }
    const added = bytes + (current.length > 0 ? 1 : 0);
    if (current.length >= MAX_PIECE_EVENTS || size + added > EVENTS_BYTES) flush();
    size += bytes + (current.length > 0 ? 1 : 0);
    current.push(event);
  }
  flush();
  return pieces;
}
