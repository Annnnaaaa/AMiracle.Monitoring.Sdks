// The masked rrweb recorder (spec §3). rrweb runs with every masking option it has; then each event
// goes through mask.ts before it reaches `emit`, so nothing unmasked ever leaves this module. Only
// the recorder chunk imports this file (never first load, never the script-tag build).

import { record } from "@rrweb/record";
import { BLOCKED_SELECTOR, maskEvent, maskText, showsOwnText, type Anonymize } from "./mask.js";
import { utf8Length, type RrwebEvent } from "./pieces.js";

export interface MaskedSettings {
  /** The app's `hide` selectors (settings.replay.hide): blocked like images. */
  hide: readonly string[];
  /** The SDK's URL anonymizer (config.anonymize). */
  anonymize: Anonymize;
}

export interface MaskedRecorder {
  /** Stops at once; nothing is emitted after it returns. Safe to call more than once. */
  stop(): void;
  /** Takes a new full snapshot now (Task 8's `before_error` checkouts). */
  checkout(): void;
}

/** A full snapshot bigger than this stops the recorder rather than freezing the page (Review Focus 2). */
export const MAX_EVENT_BYTES = 10_000_000;

/** About how many bytes of JSON a value is, without building the JSON (ruling R-t: only full
 *  snapshots are stringified here; every other event is estimated). */
export function approximateBytes(value: unknown): number {
  if (typeof value === "string") return value.length + 2;
  if (typeof value === "number") return 8;
  if (typeof value === "boolean") return 5;
  if (value === null || typeof value !== "object") return 4;
  let n = 2;
  if (Array.isArray(value)) {
    for (const item of value) n += approximateBytes(item) + 1;
    return n;
  }
  for (const key in value) n += key.length + 4 + approximateBytes((value as Record<string, unknown>)[key]);
  return n;
}

function validSelector(selector: string): boolean {
  try {
    document.createDocumentFragment().querySelector(selector);
    return true;
  } catch {
    return false;
  }
}

/** Starts recording. Never throws. An invalid `hide` selector, which could not be honoured, records nothing. */
/** `emit` gets each masked batch and about how many bytes of JSON it is (exact for a full snapshot). */
export function recordMasked(settings: MaskedSettings, emit: (events: RrwebEvent[], bytes: number) => void): MaskedRecorder {
  let stopped = false;
  let stopRrweb: (() => void) | undefined;

  const stop = (): void => {
    stopped = true;
    const handle = stopRrweb;
    stopRrweb = undefined;
    try {
      handle?.();
    } catch {
      // Recording never throws into the app.
    }
  };

  const handle: MaskedRecorder = {
    stop,
    checkout() {
      if (stopped) return;
      try {
        record.takeFullSnapshot(true);
      } catch {
        // not recording
      }
    },
  };

  // A selector the browser cannot parse would block nothing (rrweb swallows the error): record nothing.
  if (!settings.hide.every((s) => typeof s === "string" && validSelector(s)) || !validSelector(BLOCKED_SELECTOR)) {
    stopped = true;
    return handle;
  }
  const blockSelector = [BLOCKED_SELECTOR, ...settings.hide].join(", ");
  const page = document;
  const lookup = (id: number): Node | null => record.mirror.getNode(id) as Node | null;

  try {
    const result = record<RrwebEvent>({
      emit(event) {
        if (stopped) return;
        try {
          const masked = maskEvent(event, lookup, settings.anonymize, page);
          if (!masked) return;
          const snapshot = masked.type === 2;
          const bytes = snapshot ? utf8Length(JSON.stringify(masked)) : approximateBytes(masked);
          if (snapshot && bytes > MAX_EVENT_BYTES) {
            stop();
            return;
          }
          emit([masked], bytes);
        } catch {
          stop(); // an event that could not be masked is never sent
        }
      },
      maskAllInputs: true,
      maskTextSelector: "*",
      maskTextFn: (text, element) => (showsOwnText(element) ? text : maskText(text)),
      blockSelector,
      recordCanvas: false,
      recordCrossOriginIframes: false,
      collectFonts: false,
      inlineImages: false,
      slimDOMOptions: { script: true, comment: true },
      errorHandler: () => true,
    });
    if (stopped) result?.();
    else if (result) stopRrweb = result;
    else stopped = true;
  } catch {
    stop();
  }
  return handle;
}
