// The seam between the errors module and the replay recorder (spec §3 "errors mode", "The
// GlitchTip link"). Both are lazy chunks; this tiny module is the one they share, so neither pulls
// the other in: errors.ts calls `onErrorReported` for every error event that is about to leave
// (after scrubbing, dedupe and the event filters), and the recorder's modes register the handler
// once they run. With no recorder (mode off, not picked, the script-tag build) nothing is tagged.

export interface ErrorReported {
  /** The Umami replay page of the recording that covers this error; set as tag `replay`. */
  replayUrl?: string;
}

type Handler = (event: unknown) => ErrorReported;

let handler: Handler | undefined;

export function setErrorReportedHandler(next: Handler | undefined): void {
  handler = next;
}

/** Called by the errors module just before an error event is sent. Synchronous, cheap, never throws. */
export function onErrorReported(event: unknown): ErrorReported {
  try {
    return handler?.(event) ?? {};
  } catch {
    return {};
  }
}
