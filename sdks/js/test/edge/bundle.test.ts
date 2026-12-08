import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

// R5 (brief/global constraints): "npm run build must pass and build ./edge. The edge bundle must
// contain no Node built-ins (node:*, fs, http)." R14 carves out exactly one exception:
// `node:async_hooks`, imported statically by tracer.ts (controller ruling R14) -- everything else
// stays banned, and so does any computed `import(...)` specifier (the thing R14 replaced).
//
// dist/ is built fresh by test/global-setup.ts before any test file runs, never a stale build from
// before a source change. Not here: a build in this file would wipe dist/ under the Next.js
// fixture's concurrent `next build`.

const ROOT = process.cwd();
const DIST_EDGE_JS = join(ROOT, "dist", "edge.js");

/**
 * `dist/edge.js`'s own text, plus every LOCAL chunk file it (transitively) imports. Since Task 6
 * (`src/next/index.ts`'s `register()`) started dynamically importing the exact same
 * `src/edge/index.ts` module this entry re-exports, esbuild's code splitting now factors that
 * shared module out into its own `dist/chunk-*.js` file instead of inlining it directly into
 * `dist/edge.js` -- a smaller bundle overall, and this closure (not `dist/edge.js` alone) is what
 * actually ships to a Cloudflare Worker/Vercel Edge Function, so it is what R14's "no Node
 * built-in but node:async_hooks" and "deps stay external" guarantees are checked against. Only
 * relative (`./chunk-*.js`) specifiers are followed -- a bare package name (`@sentry/cloudflare`)
 * is exactly the "left external" case these tests assert, not something to read off disk here.
 */
function readBundleClosure(entryPath: string): string {
  const seen = new Set<string>();
  const texts: string[] = [];
  const queue = [entryPath];
  while (queue.length > 0) {
    const path = queue.shift()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = readFileSync(path, "utf8");
    texts.push(text);
    const relativeSpecifiers = text.match(/from\s*["'](\.[^"']+)["']/g) ?? [];
    for (const match of relativeSpecifiers) {
      const specifier = match.match(/["'](\.[^"']+)["']/)![1]!;
      queue.push(join(dirname(path), specifier));
    }
  }
  return texts.join("\n");
}

describe("dist/edge.js: Node built-ins", () => {
  it("the built edge bundle exists and is not stale relative to src/edge", () => {
    expect(existsSync(DIST_EDGE_JS)).toBe(true);
    const distMtime = statSync(DIST_EDGE_JS).mtimeMs;
    const srcFiles = ["index.ts", "tracer.ts", "exporter.ts", "sentry.ts"].map((f) => join(ROOT, "src", "edge", f));
    for (const srcFile of srcFiles) {
      expect(statSync(srcFile).mtimeMs).toBeLessThanOrEqual(distMtime);
    }
  });

  it("allows exactly the node:async_hooks specifier -- no other Node built-in", () => {
    const text = readBundleClosure(DIST_EDGE_JS);

    const nodeSpecifiers = text.match(/node:[a-z0-9/_-]+/gi) ?? [];
    const unexpected = nodeSpecifiers.filter((s) => s !== "node:async_hooks");
    expect(unexpected).toEqual([]);
    expect(nodeSpecifiers).toContain("node:async_hooks"); // the one allowed exception, and it must actually be there

    expect(text).not.toMatch(/from\s*["']fs["']/);
    expect(text).not.toMatch(/from\s*["']http["']/);
    expect(text).not.toMatch(/require\(\s*["']fs["']\s*\)/);
    expect(text).not.toMatch(/require\(\s*["']http["']\s*\)/);
  });

  it("imports node:async_hooks with a literal specifier, never a computed import( expression", () => {
    const text = readBundleClosure(DIST_EDGE_JS);

    // The exact shape tracer.ts's static import compiles to: a literal string specifier, not a
    // runtime-computed one (e.g. `["node", "async_hooks"].join(":")`, R14's whole reason for
    // being -- that shape evades this grep instead of satisfying it, which is exactly the bug).
    expect(text).toMatch(/\bimport\s*\{[^}]*AsyncLocalStorage[^}]*\}\s*from\s*["']node:async_hooks["']/);

    // No computed `import(` call anywhere (a template literal, concatenation, or `.join(...)`
    // feeding `import(...)` -- the pattern this file now forbids outright).
    const dynamicImportCalls = text.match(/\bimport\s*\(\s*[^)]*\)/g) ?? [];
    for (const call of dynamicImportCalls) {
      expect(call).toMatch(/^import\s*\(\s*["'][^"'`]*["']\s*\)$/);
    }
  });

  it("leaves its npm dependencies external (imports them by package name, does not bundle them)", () => {
    const text = readBundleClosure(DIST_EDGE_JS);
    expect(text).toMatch(/from\s*["']@sentry\/cloudflare["']/);
    expect(text).toMatch(/from\s*["']@sentry\/vercel-edge["']/);
  });
});
