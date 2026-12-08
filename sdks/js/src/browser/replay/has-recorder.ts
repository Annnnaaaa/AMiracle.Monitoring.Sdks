// Whether this build has the recorder. The script-tag build resolves this file to
// has-recorder-none.ts (tsup.config.ts), so a page there asks for no visit token when only the
// recorder would have used it (ruling R-h: no recorder in that build).
export const HAS_RECORDER: boolean = true;
