// The page's one budget for the tunnel's replay bucket (20 requests a minute per visitor, shared by
// `/_m/v` and `/_m/r`): the visit token request, record pieces and heatmap batches all take a slot
// here, at most PACE_LIMIT in any rolling minute in total (ruling R-s). Kept in memory, per page.

export const PACE_LIMIT = 18;
export const PACE_WINDOW_MS = 60_000;

const sentAt: number[] = [];

function prune(now: number): void {
  while (sentAt.length > 0 && now - sentAt[0]! >= PACE_WINDOW_MS) sentAt.shift();
}

/** Takes a slot for one request now; false when this minute's budget is spent (send nothing). */
export function takeSlot(now = Date.now()): boolean {
  prune(now);
  if (sentAt.length >= PACE_LIMIT) return false;
  sentAt.push(now);
  return true;
}

/** Milliseconds until a slot frees (0 when one is free now). */
export function nextSlotIn(now = Date.now()): number {
  prune(now);
  return sentAt.length < PACE_LIMIT ? 0 : sentAt[0]! + PACE_WINDOW_MS - now;
}

/** Test-only. */
export function resetPaceForTests(): void {
  sentAt.length = 0;
}
