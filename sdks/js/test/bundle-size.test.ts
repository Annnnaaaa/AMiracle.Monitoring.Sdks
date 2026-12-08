import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { build, type Metafile } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Plan Task 9: the browser bundle, measured as a page downloads it (an app bundled the way a site
// bundles it: esbuild, minified, code splitting; each feature's dynamic import() its own chunk).
//
// The plan's budget (errors + analytics + vitals about 15 KB gzipped) cannot be met with Sentry's
// browser SDK: its chunk alone measured 32.1 KB on 2026-10-22 (@sentry/core and @sentry/browser).
// The limits below are the measured sizes plus headroom, so a regression fails here; whether to
// shrink Sentry or accept the size is still open. Measured 2026-11-28 (after the final replay
// review's fixes): first load 14.2 KB (13.66 before replay), errors 31.8 KB, traces 20.0 KB, replay
// loader 2.7 KB, recorder 28.0 KB, total 96.7 KB.
// Session replay: the recorder chunk (@rrweb/record 2.0.1 and the masking, with the attribute
// allowlist and the errors-buffer cap) measured 28.0 KB on 2026-11-28; its limit is that plus 10%.
// Not first load: only a page that will record loads it.
const RECORDER_MEASURED_KB = 28.0;
const RECORDER_LIMIT_KB = Math.round(RECORDER_MEASURED_KB * 1.1 * 10) / 10;
const LIMITS_KB = {
  firstLoad: 15, // the entry, analytics, vitals and the shared OpenTelemetry API: the plan's 15 KB, met without Sentry
  errors: 36, // Sentry, loaded through a dynamic import after initMonitoring
  traces: 22, // the OpenTelemetry web SDK, loaded only when traces is on
  replayLoader: 4, // settings, visit token, heatmaps and the recorder seam: one lazy chunk, fetched after load and an idle moment
  recorder: RECORDER_LIMIT_KB, // the masked rrweb recorder: loaded only in a page that records
  total: 70 + RECORDER_LIMIT_KB,
};

const ROOT = process.cwd();
let work: string;
let chunks: { file: string; gzipKb: number; inputs: string[]; imports: string[] }[];

beforeAll(async () => {
  // Inside the package, so the bundler resolves the SDK's dependencies from its node_modules,
  // exactly as it would in an app that installed the package.
  work = mkdtempSync(join(ROOT, ".bundle-check-"));
  const entry = join(work, "app.js");
  writeFileSync(entry, `import { initMonitoring } from "../dist/browser.js";\ninitMonitoring({ app: "budget" });\n`);
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    splitting: true,
    format: "esm",
    minify: true,
    outdir: join(work, "out"),
    metafile: true,
    logLevel: "silent",
  });
  chunks = Object.entries((result.metafile as Metafile).outputs)
    .filter(([file]) => file.endsWith(".js"))
    .map(([file, info]) => ({
      file,
      gzipKb: gzipSync(readFileSync(file)).length / 1024,
      inputs: Object.keys(info.inputs).map((i) => i.replace(/\\/g, "/")),
      // Static imports only: a dynamic import() is fetched later, not with the chunk that names it.
      imports: info.imports.filter((i) => i.kind === "import-statement").map((i) => i.path),
    }));
}, 120_000);

afterAll(() => rmSync(work, { recursive: true, force: true }));

// The replay chunks sit behind `import("./replay/start.js")`, which initMonitoring runs only after the
// page has loaded, and the recorder (rrweb) behind start's own `import("./recorder.js")`; none is
// first load. A small chunk the two share (piece.ts's limits) loads with the replay loader.
const isRecorder = (c: { inputs: string[] }) => c.inputs.some((i) => /(^|\/)dist\/recorder-[A-Z0-9]+\.js$/.test(i) || i.includes("node_modules/rrweb/") || i.includes("node_modules/@rrweb/"));
const isReplay = (c: { file: string; inputs: string[] }) =>
  isRecorder(c) || c.inputs.some((i) => /(^|\/)dist\/start-[A-Z0-9]+\.js$/.test(i)) || replayShared().has(c.file);
/** Chunks the replay loader or the recorder import statically that the entry does not. */
function replayShared(): Set<string> {
  const reach = (roots: typeof chunks) => {
    const seen = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const i of chunks.find((c) => c.file === file)?.imports ?? []) walk(i);
    };
    roots.forEach((c) => walk(c.file));
    return seen;
  };
  const fromEntry = reach(chunks.filter((c) => c.inputs.some((i) => i.endsWith("/app.js"))));
  const roots = chunks.filter((c) => isRecorder(c) || c.inputs.some((i) => /(^|\/)dist\/start-[A-Z0-9]+\.js$/.test(i)));
  return new Set([...reach(roots)].filter((f) => !fromEntry.has(f)));
}
const has = (c: { inputs: string[] }, fragment: string) => c.inputs.some((i) => i.includes(fragment));
const sum = (list: { gzipKb: number }[]) => list.reduce((s, c) => s + c.gzipKb, 0);

describe("browser bundle sizes", () => {
  it("what every page pays (entry, analytics, vitals) stays small", () => {
    const firstLoad = chunks.filter((c) => !has(c, "node_modules/@sentry/") && !has(c, "@opentelemetry/sdk-trace-web") && !isReplay(c));
    expect(sum(firstLoad), `first load ${sum(firstLoad).toFixed(1)} KB gz`).toBeLessThanOrEqual(LIMITS_KB.firstLoad);
  });

  it("errors (Sentry) is its own lazily loaded chunk, within its limit", () => {
    const errors = chunks.filter((c) => has(c, "node_modules/@sentry/"));
    expect(errors.length, "Sentry must not be in the entry chunk").toBeGreaterThan(0);
    expect(sum(errors), `errors ${sum(errors).toFixed(1)} KB gz`).toBeLessThanOrEqual(LIMITS_KB.errors);
  });

  it("replay settings, token and heatmaps are their own lazily loaded chunk, within its limit", () => {
    const replay = chunks.filter((c) => isReplay(c) && !isRecorder(c));
    expect(replay.length, "the replay loader must not be in the entry chunk").toBeGreaterThan(0);
    expect(sum(replay), `replay loader ${sum(replay).toFixed(1)} KB gz`).toBeLessThanOrEqual(LIMITS_KB.replayLoader);
  });

  it("the masked recorder (rrweb) is its own lazily loaded chunk, within its limit", () => {
    const recorder = chunks.filter(isRecorder);
    expect(recorder.length, "the recorder must not be in the entry or replay loader chunk").toBeGreaterThan(0);
    for (const c of recorder) expect(c.inputs.some((i) => i.endsWith("/app.js") || /(^|\/)dist\/start-/.test(i)), c.file).toBe(false);
    expect(sum(recorder), `recorder ${sum(recorder).toFixed(1)} KB gz`).toBeLessThanOrEqual(LIMITS_KB.recorder);
  });

  it("the script-tag build (one IIFE, dynamic imports inlined) carries no rrweb", () => {
    const script = readFileSync(join(ROOT, "dist", "script.js"), "utf8");
    // rrweb-only markers: its blocked-element size attributes and its snapshot API.
    for (const marker of ["rr_width", "takeFullSnapshot", "isAttachIframe", "data-amiracle-unmask"]) {
      expect(script.includes(marker), `${marker} in dist/script.js`).toBe(false);
    }
    // the heatmap collector is still there
    expect(script).toContain('"heatmap"');
  });

  it("traces is its own chunk, loaded only when traces is on, within its limit", () => {
    const traces = chunks.filter((c) => has(c, "@opentelemetry/sdk-trace-web"));
    expect(traces.length).toBeGreaterThan(0);
    expect(sum(traces), `traces ${sum(traces).toFixed(1)} KB gz`).toBeLessThanOrEqual(LIMITS_KB.traces);
  });

  it("everything together stays within the total", () => {
    expect(sum(chunks), `total ${sum(chunks).toFixed(1)} KB gz`).toBeLessThanOrEqual(LIMITS_KB.total);
  });

  it("a bare side-effect import of the entries that start monitoring is not tree-shaken away", async () => {
    // package.json "sideEffects": bundlers drop `import "pkg/x"` for a module declared side-effect
    // free, so `./script` (autoInit) and `./node/register` (startMonitoring) must be listed. The
    // import goes through the package name (a self-reference), so the bundler reads this
    // package.json as an app's bundler would; the dependencies stay external, they are not under test.
    for (const [specifier, marker, platform] of [
      ["@annnnaaaa/monitoring/script", "data-app", "browser"],
      ["@annnnaaaa/monitoring/node/register", "AMIRACLE_INGEST_ENDPOINT", "node"],
    ] as const) {
      const entry = join(work, `side-effect-${platform}.js`);
      writeFileSync(entry, `import "${specifier}";\n`);
      const out = await build({ entryPoints: [entry], bundle: true, write: false, format: "esm", platform, external: ["@opentelemetry/*", "@sentry/*", "web-vitals"], logLevel: "silent" });
      expect(out.outputFiles[0]?.text, `${specifier} was dropped by the bundler`).toContain(marker);
    }
  });

  it("the errors and recorder chunks share one copy of the replay link (one handler, so the tag can work)", () => {
    // tsup keeps a "// src/..." comment per module; a copy in each chunk would be two handlers.
    const dist = join(ROOT, "dist");
    const withLink = readdirSync(dist).filter((f) => f.endsWith(".js") && f !== "script.js" && readFileSync(join(dist, f), "utf8").includes("// src/browser/replay/link.ts"));
    expect(withLink).toHaveLength(1);
    for (const prefix of ["errors-", "recorder-"]) {
      const chunk = readdirSync(dist).find((f) => f.startsWith(prefix) && f.endsWith(".js"))!;
      expect(readFileSync(join(dist, chunk), "utf8"), `${chunk} imports the shared link`).toContain(`"./${withLink[0]}"`);
    }
  });

  it("the entry chunk carries none of the feature SDKs", () => {
    const entry = chunks.find((c) => c.inputs.some((i) => i.endsWith("/app.js")));
    expect(entry).toBeDefined();
    for (const heavy of ["node_modules/@sentry/", "node_modules/@opentelemetry/sdk", "node_modules/web-vitals", "node_modules/rrweb/", "node_modules/@rrweb/"]) {
      expect(has(entry!, heavy), `${heavy} in the entry chunk`).toBe(false);
    }
  });
});
