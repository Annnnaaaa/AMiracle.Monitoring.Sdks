// `@a-miracle/monitoring/node/register`: a side-effecting import that calls startMonitoring()
// for apps that prefer `node --import` / a preload script over an explicit call in app code
// (the same one-line intent as .NET's `builder.AddAMiracleMonitoring();`, for a start-up style
// where there is no builder to call it on). Idempotent like startMonitoring itself: importing
// this module twice, or importing it after the app already called startMonitoring() directly,
// does not add a second exporter per signal.

import { startMonitoring } from "./index.js";

startMonitoring();
