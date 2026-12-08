// The recorder chunk's entry (a lazy chunk with its own bundle-size row): `start.ts` dynamically
// imports this file when the mode is not `off`, the share draw picked the page and the browser has
// CompressionStream, and calls `startRecorder`. The masked rrweb recorder (masked.ts, mask.ts) and
// the splitting into Umami-sized pieces (pieces.ts) live beside it; modes.ts runs the `errors` and
// `sample` modes. The script-tag build swaps this file for recorder-none.ts (no rrweb).

import { startModes } from "./modes.js";
import type { ReplayConfig, ClientSettings } from "./settings.js";

export { recordMasked, type MaskedRecorder, type MaskedSettings } from "./masked.js";
export { splitIntoPieces, type RrwebEvent } from "./pieces.js";

export interface RecorderContext {
  settings: ClientSettings;
  token: string;
  config: ReplayConfig;
  /** Consent, asked live: the recorder must stop queuing and sending while this is false. */
  allowed: () => boolean;
}

export function startRecorder(context: RecorderContext): void {
  startModes(context);
}
