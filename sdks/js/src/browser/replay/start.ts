// The per-page decision (spec §2 step 5, §4). Loaded lazily from `initMonitoring`, after the
// page's `load` event and an idle moment, and only for a page that passed the cheap checks there
// (replay on, analytics on, no Do Not Track, consent). Settings are fetched once per page load; the
// `share` draw for replay and the one for heatmaps are independent and made once per page load
// (kept in memory, never in browser storage). The visit token is requested only when at least one
// of them picked this page.

import { HAS_RECORDER } from "./has-recorder.js";
import { startHeatmaps } from "./heatmaps.js";
import { loadReplaySettings, type ClientSettings, type ReplayConfig } from "./settings.js";
import { getVisitToken } from "./visit.js";

interface Decision {
  settings: ClientSettings;
  replay: boolean;
  heatmaps: boolean;
}

let decision: Promise<Decision | null> | undefined;
let begun = false;

async function decide(config: ReplayConfig): Promise<Decision | null> {
  const settings = await loadReplaySettings(config);
  if (!settings) return null;
  const replay = settings.replay.mode !== "off" && Math.random() < settings.replay.share;
  const heatmaps = settings.heatmaps.enabled && Math.random() < settings.heatmaps.share;
  return replay || heatmaps ? { settings, replay, heatmaps } : null;
}

/** The recorder is its own chunk (Task 7); heatmaps never load it. */
const loadRecorder = () => import("./recorder.js");

/** Pieces leave gzipped; a browser without CompressionStream never records (nothing goes uncompressed). */
const canCompress = (): boolean => typeof (globalThis as { CompressionStream?: unknown }).CompressionStream === "function";

/** Never throws. `allowed` is asked again just before the token request, so a consent withdrawn
 *  while the settings were in flight stops the page there. */
export async function startReplay(config: ReplayConfig, allowed: () => boolean): Promise<void> {
  if (begun) return;
  begun = true;
  try {
    decision ??= decide(config);
    const picked = await decision;
    if (!picked) return;
    const replay = picked.replay && HAS_RECORDER && canCompress();
    if (!replay && !picked.heatmaps) return;
    if (!allowed()) {
      begun = false; // consent may still arrive; the decision is kept
      return;
    }
    const token = await getVisitToken(config);
    if (!token) return;
    if (!allowed()) {
      begun = false;
      return;
    }
    if (picked.heatmaps) startHeatmaps(picked.settings, token, config, allowed);
    if (replay) {
      const { startRecorder } = await loadRecorder();
      startRecorder({ settings: picked.settings, token, config, allowed });
    }
  } catch {
    // Recording never throws into the app.
  }
}

/** Test-only. */
export function resetReplayForTests(): void {
  decision = undefined;
  begun = false;
}
