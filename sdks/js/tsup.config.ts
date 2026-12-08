import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, win32 } from "node:path";
import { defineConfig, type Options } from "tsup";

// tsup's CommonJS pass writes absolute paths (the build folder, so the builder's user and folder
// names) into the maps' "sources" and "file". The maps ship in the package: make every path
// relative to the map, as the ESM maps already are (test/sourcemap-paths.test.ts).
const absolute = (p: string): boolean => isAbsolute(p) || win32.isAbsolute(p);
async function relativizeSourceMaps(): Promise<void> {
  const dist = resolve("dist");
  if (!existsSync(dist)) return;
  // Only the .cjs maps: the next config writes them and nothing else does, while the other configs
  // build in parallel and may be writing their own maps at this moment.
  for (const f of readdirSync(dist).filter((n) => n.endsWith(".cjs.map"))) {
    const file = resolve(dist, f);
    const map = JSON.parse(readFileSync(file, "utf8")) as { sources?: string[]; file?: string };
    let changed = false;
    if (map.sources) {
      map.sources = map.sources.map((s) => {
        if (!absolute(s)) return s;
        changed = true;
        return relative(dirname(file), s).replaceAll("\\", "/");
      });
    }
    if (map.file && absolute(map.file)) {
      map.file = map.file.split(/[\\/]/).pop();
      changed = true;
    }
    if (changed) writeFileSync(file, JSON.stringify(map));
  }
}

// One entry per package.json "exports" subpath (brief Task 1, Step 1). The shared core
// (src/core/*) is not published on its own: it has no entry here, only the modules that
// import it. Most of these source files land in later tasks (2: node, 3: tunnel, 4: browser,
// 5: edge, 9: next, 9: script); this config names them up front so each task only has to add
// its file and nothing else.
const candidates: Record<string, string> = {
  browser: "src/browser/index.ts",
  node: "src/node/index.ts",
  "node-register": "src/node/register.ts",
  edge: "src/edge.ts",
  tunnel: "src/tunnel.ts",
  next: "src/next.ts",
  "next-tunnel": "src/next/tunnel.ts",
  "amiracle-next-build": "src/cli/amiracle-next-build.ts",
  script: "src/script/index.ts",
};

// "script" (the <script src="...">`-tag entry, Task 4 Step 5) is built separately below: it is
// the one entry that must become a single, dependency-free IIFE file a plain <script> tag can
// load with no bundler or npm resolution on the consuming page, unlike every other subpath here,
// which stays ESM with its npm dependencies left external. "next" is also split out (Task 6
// review, controller ruling R16): it is the only subpath that needs a CJS build alongside its ESM
// one (a Next.js 16 `next.config.ts` is transpiled and then `require()`-d, which needs a
// "require" export condition `withAMiracle` can resolve through), so it gets its own tsup config
// with `format: ["esm", "cjs"]` instead of joining the ESM-only node-like group below.
const { script: scriptFile, browser: browserFile, next: nextFile, ...nodeLikeCandidates } = candidates;

const browserEntry = browserFile && existsSync(browserFile) ? { browser: browserFile } : undefined;
const nextEntry = nextFile && existsSync(nextFile) ? { next: nextFile } : undefined;
const nodeLikeEntry = Object.fromEntries(Object.entries(nodeLikeCandidates).filter(([, file]) => existsSync(file)));
const scriptEntry = scriptFile && existsSync(scriptFile) ? { script: scriptFile } : undefined;

// `npm run build` must pass at the end of every task (ruling R5). tsup's CLI errors with "no
// input files" on an empty entry map rather than treating it as a no-op, so — right now, with
// only the core in place (Task 1) and none of the files above yet written — exit here, before
// tsup's own validation runs, instead of adding an unrequested public entry just to give it
// something to build. Each later task's first real entry makes this branch stop triggering.
if (!browserEntry && !nextEntry && Object.keys(nodeLikeEntry).length === 0 && !scriptEntry) {
  console.log("No public entry point exists yet (sdks/js/src/{browser,node,edge,tunnel,next,script}.ts); nothing to build.");
  process.exit(0);
}

const configs: Options[] = [];

// `browser` is split out from the node-platform config below (Task 6 fold-in from Task 5's
// review -- it was previously built with `platform: "node"` and `removeNodeProtocol: false`
// alongside every other library entry, which happened to be harmless for a browser bundle that
// imports no Node built-ins at all, but was never actually the right platform for it): a browser
// bundle must get esbuild's "browser" conditions/shims (e.g. for anything a transitive dependency
// branches on `typeof window`), and `removeNodeProtocol: false` is meaningless here since it has
// no "node:"-prefixed import to preserve in the first place.
if (browserEntry) {
  configs.push({
    entry: browserEntry,
    format: ["esm"],
    platform: "browser",
    dts: true,
    sourcemap: true,
    clean: true,
    // true: a dynamic `import()` of a LOCAL module -- browser.ts's `import("./errors.js")`/
    // `import("./traces.js")`, gated on the `errors`/`traces` flags -- only stays lazy when
    // esbuild is allowed to put that module in its own chunk file. With splitting off, esbuild
    // instead inlines the dynamically-imported module straight into the one output file (as a
    // `Promise.resolve().then(() => ...)` around already-bundled code), which drags its own
    // top-level `import * as Sentry from "@sentry/browser"` / `@opentelemetry/sdk-trace-web` etc.
    // into dist/browser.js unconditionally -- exactly what the bundle budget (global constraints;
    // Task 9) forbids. Verified by inspecting dist/browser.js directly: with this on, those
    // imports move into their own chunk file, never statically imported by the entry itself.
    splitting: true,
  });
}

// R16: `next.js` (ESM, for `register()`'s dynamic imports and for any plain `import` consumer --
// `instrumentation.ts`, a `.mjs`/`.js` `next.config`) and `next.cjs` (for a `.ts` `next.config`,
// which Next.js transpiles and then loads with a plain `require()` -- see package.json's own
// "./next" export, which now declares both an "import" and a "require" condition pointing at
// these two files). `splitting` stays on for both: `register()`'s dynamic imports of
// `../edge/index.js`/`../node/index.js` (src/next/index.ts) are no longer shared with the `edge`/
// `tunnel-like `node` top-level entries built below -- this is its own, separate esbuild pass --
// so `dist/edge.js`/`dist/node.js` stay exactly as self-contained as before this entry existed.
if (nextEntry) {
  configs.push({
    entry: nextEntry,
    format: ["esm", "cjs"],
    platform: "node",
    removeNodeProtocol: false,
    dts: true,
    sourcemap: true,
    clean: configs.length === 0,
    splitting: true,
    // The only CommonJS build, so the only one whose maps get absolute paths.
    onSuccess: relativizeSourceMaps,
  });
}

if (Object.keys(nodeLikeEntry).length > 0) {
  configs.push({
    entry: nodeLikeEntry,
    format: ["esm"],
    platform: "node",
    // tsup's own default (true) strips the "node:" prefix from built-in specifiers -- fine for
    // node.js/tunnel.js/etc, which import no Node built-ins directly at all, but it silently
    // rewrote tracer.ts's own `import { AsyncLocalStorage } from "node:async_hooks"` down to the
    // un-prefixed `"async_hooks"` in dist/edge.js (controller ruling R14), which workerd's
    // `nodejs_compat` does not resolve -- it only intercepts the `node:`-prefixed specifier.
    // Verified directly: with this `false`, the `node:` prefix survives in dist/edge.js
    // unchanged; edge.build.test.ts checks this.
    removeNodeProtocol: false,
    // Not exercised by Task 1 (entry is always empty here): the first task that adds a real
    // entry should confirm this still works under the pinned typescript version before relying
    // on it — tsup's dts bundling (rollup-plugin-dts) uses the TypeScript compiler API, which
    // newer TypeScript majors have reworked.
    dts: true,
    sourcemap: true,
    // Cleans dist/ once, before any config in this array writes to it; the browser config above
    // (if present) already ran clean:true -- only the FIRST config pushed should ever clean, or a
    // later one would erase what an earlier one just built.
    clean: configs.length === 0,
    splitting: true,
  });
}

if (scriptEntry) {
  configs.push({
    entry: scriptEntry,
    format: ["iife"],
    platform: "browser",
    // A <script> tag has no module resolution of its own: every dependency (Sentry, web-vitals,
    // the OpenTelemetry web SDK) is bundled into the one file rather than left external, which is
    // tsup's default for anything listed in package.json "dependencies".
    noExternal: [/.*/],
    // package.json's "./script" export still declares a "types" field (set up in Task 1,
    // alongside every other subpath); the IIFE output has no ES module exports a bundler could
    // use, but the small .d.ts generated here (readOptions/autoInit) keeps that field pointing
    // at a real file rather than a dangling one.
    dts: true,
    sourcemap: true,
    clean: configs.length === 0,
    splitting: false,
    // An IIFE inlines every dynamic import, so the replay recorder (rrweb) would ship in every page
    // that loads the tag. Here the recorder seam resolves to a no-op; heatmaps still work (ruling R-h).
    esbuildPlugins: [
      {
        name: "no-replay-recorder",
        setup(build) {
          build.onResolve({ filter: /^\.\/recorder\.js$/ }, (args) =>
            /[\\/]browser[\\/]replay[\\/]start\.ts$/.test(args.importer) ? { path: resolve("src/browser/replay/recorder-none.ts") } : undefined,
          );
          // ...and start.ts knows it, so a page only the recorder would have used asks for no visit token.
          build.onResolve({ filter: /^\.\/has-recorder\.js$/ }, (args) =>
            /[\\/]browser[\\/]replay[\\/]start\.ts$/.test(args.importer) ? { path: resolve("src/browser/replay/has-recorder-none.ts") } : undefined,
          );
        },
      },
    ],
    minify: true,
    // tsup's default for "iife" is "<name>.global.js" (to avoid colliding with a cjs build of
    // the same entry); package.json's "./script" export points at "./dist/script.js" exactly.
    outExtension: () => ({ js: ".js" }),
  });
}

export default defineConfig(configs);
