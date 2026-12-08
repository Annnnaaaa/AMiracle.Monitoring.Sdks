// The recorder seam in the script-tag build (dist/script.js): a single IIFE inlines every dynamic
// import, so the real recorder would put rrweb into every page that loads the tag. That build
// resolves `./recorder.js` to this file instead (tsup.config.ts); replay recording is a bundler-only
// feature, heatmaps still work.

import type { RecorderContext } from "./recorder.js";

export function startRecorder(_context: RecorderContext): void {
  // no recorder in the script-tag build
}
