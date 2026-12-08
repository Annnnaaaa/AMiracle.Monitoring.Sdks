// End-to-end tests against the fixture Next.js app (brief, Task 6 Step 1): a real `next build`
// then `next start`, with the receiver standing in for both the ingest gate/GlitchTip and, for
// the source-map tests, GlitchTip's own release/file-upload API. Next.js 16 builds are slow
// (brief): one build per describe block, generous timeouts throughout, and the fixture's own
// `.next`/`node_modules` are git-ignored (test/fixtures/next-app's own package.json pulls this
// package in via `file:../../..`, the same way any real consumer's `node_modules` would).

import { spawn, type ChildProcess } from "node:child_process";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startReceiver, type Receiver } from "../support/otlp-receiver.js";

const ROOT = process.cwd(); // sdks/js
const FIXTURE_DIR = join(ROOT, "test", "fixtures", "next-app");
// Turbopack builds (the default, used by the first describe block) finish in well under a
// minute; a webpack build (forced by `--webpack` for the source-map tests below, since
// Turbopack does not run webpack plugins at all) is considerably slower -- generous timeouts
// throughout (brief).
const BUILD_TIMEOUT_MS = 480_000;
const SERVER_READY_TIMEOUT_MS = 60_000;

function ingestKey(): string {
  return "amk_srv_" + "a".repeat(24);
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (address === null || typeof address === "string") {
        srv.close(() => reject(new Error("no port assigned")));
        return;
      }
      const { port } = address;
      srv.close(() => resolve(port));
    });
  });
}

interface ChildResult {
  code: number;
  output: string;
}

/** Runs `command args` to completion and resolves with its exit code and combined stdout+stderr
 *  -- never rejects on a non-zero exit, so a caller that needs to inspect a FAILED run's output
 *  (the "missing variable"/"upload failure" warnings below) does not have to parse an Error's
 *  message to get at it. */
function runChild(command: string, args: string[], cwd: string, env: Record<string, string | undefined>): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      cwd,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ...env } as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    proc.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    proc.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`${command} ${args.join(" ")} timed out after ${BUILD_TIMEOUT_MS}ms\n${output}`));
    }, BUILD_TIMEOUT_MS);
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, output });
    });
  });
}

/**
 * Async (`spawn`), not `execFileSync`/`spawnSync`: the receiver (an `http.Server` in THIS same
 * process) must keep servicing requests -- including the source-map upload's own fetch calls
 * made by the `next build` child process below -- while the build runs. A synchronous child
 * process call blocks this process's entire event loop until the child exits, so the receiver's
 * socket would never get a chance to accept or respond to anything the build sends it; the
 * build's own fetch calls would then hang until undici's own headers timeout, every upload
 * reported as failed, and the receiver would see no requests at all despite the build itself
 * reporting success (found running this test for real: a ~380s build with zero requests
 * recorded, matching undici's ~300s default headers timeout plus build overhead).
 */
async function runNextBuild(env: Record<string, string | undefined>, extraArgs: string[] = []): Promise<void> {
  const nextBin = join(FIXTURE_DIR, "node_modules", "next", "dist", "bin", "next");
  const result = await runChild(process.execPath, [nextBin, "build", ...extraArgs], FIXTURE_DIR, env);
  if (result.code !== 0) throw new Error(`next build exited with code ${result.code}\n${result.output}`);
}

/** `amiracle-next-build`, this package's OWN just-built bin (dist/amiracle-next-build.js, not
 *  the fixture's own node_modules -- it is never installed there, the same as a real consumer
 *  would run it via `node_modules/.bin/amiracle-next-build` resolving to THIS package's dist).
 *  Never throws on a non-zero exit (unlike `runNextBuild` above): every scenario this wrapper
 *  handles -- missing settings, a failed upload -- is supposed to still exit 0 (`next build`'s
 *  own code), so a test asserting that needs the actual code, not a thrown Error. */
function runAmiracleNextBuild(
  env: Record<string, string | undefined>,
  extraArgs: string[] = [],
  cwd: string = FIXTURE_DIR,
): Promise<ChildResult> {
  const bin = join(ROOT, "dist", "amiracle-next-build.js");
  return runChild(process.execPath, [bin, ...extraArgs], cwd, env);
}

/**
 * `fetch()` silently drops an `Origin` header set by the caller -- the Fetch spec marks it a
 * "forbidden request header" (browser/runtime-controlled only), and Node's own `fetch`
 * (undici) follows that spec. There is no way to test the same-origin tunnel guard's `Origin`
 * fallback through `fetch()` at all; `node:http`'s own `request()` does not enforce that
 * restriction, so this test uses it instead, for this one request.
 */
function postWithOrigin(url: string, origin: string, body: string, contentType: string): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = httpRequest(
      {
        method: "POST",
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        headers: { "content-type": contentType, "content-length": Buffer.byteLength(body), origin },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function waitForServer(url: string, timeoutMs: number): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      const response = await fetch(url);
      await response.body?.cancel().catch(() => undefined);
      return;
    } catch {
      if (Date.now() - start > timeoutMs) throw new Error(`server at ${url} did not become ready within ${timeoutMs}ms`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

async function startNextServer(port: number, env: Record<string, string | undefined>): Promise<ChildProcess> {
  const nextBin = join(FIXTURE_DIR, "node_modules", "next", "dist", "bin", "next");
  const proc = spawn(process.execPath, [nextBin, "start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: FIXTURE_DIR,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ...env } as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"] as const,
  });
  let stderr = "";
  proc.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  try {
    await waitForServer(`http://127.0.0.1:${port}/`, SERVER_READY_TIMEOUT_MS);
  } catch (error) {
    proc.kill();
    throw new Error(`${(error as Error).message}\nstderr:\n${stderr}`);
  }
  return proc;
}

function stopProcess(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    proc.once("exit", () => resolve());
    proc.kill();
    // Windows' `taskkill`-less `Process.kill()` on a Node child does not always reap promptly;
    // this test must not hang forever on teardown.
    setTimeout(resolve, 5000);
  });
}

describe("Next.js fixture app: register() routing and tracing (brief Task 6 Step 1)", () => {
  let receiver: Receiver;
  let serverProcess: ChildProcess | undefined;
  let port: number;

  beforeAll(async () => {
    receiver = await startReceiver();
    port = await getFreePort();
    const env = {
      AMIRACLE_APP: "next-fixture",
      AMIRACLE_INGEST_ENDPOINT: receiver.url,
      AMIRACLE_INGEST_KEY: ingestKey(),
      AMIRACLE_UMAMI_URL: receiver.url,
      AMIRACLE_UMAMI_WEBSITE_ID: "fixture-site",
      // No SENTRY_AUTH_TOKEN: withAMiracle must build and upload nothing (this describe block's
      // own dedicated test for that, below, does not need its own separate build).
    };
    await runNextBuild(env);
    serverProcess = await startNextServer(port, env);
  }, BUILD_TIMEOUT_MS + SERVER_READY_TIMEOUT_MS);

  afterAll(async () => {
    await stopProcess(serverProcess);
    await receiver?.stop();
  }, 30_000);

  it(
    "a page request produces a server span for the route",
    async () => {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(response.status).toBe(200);
      await response.text();

      const reqs = await receiver.waitFor((rs) => rs.some((r) => r.path.includes("/v1/traces")), 15_000);
      const spans = reqs.filter((r) => r.path.includes("/v1/traces")).flatMap((r) => receiver.decodeTraces(r));
      const serverSpan = spans.find((s) => s.kind === 2 && s.name.includes("/"));
      expect(serverSpan).toBeDefined();
    },
    30_000,
  );

  it(
    "an API route's own outgoing fetch is a client span, child of that route's server span",
    async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/ping`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("pong");

      const reqs = await receiver.waitFor(
        (rs) => rs.filter((r) => r.path.includes("/v1/traces")).flatMap((r) => receiver.decodeTraces(r)).some((s) => s.kind === 3),
        15_000,
      );
      const spans = reqs.filter((r) => r.path.includes("/v1/traces")).flatMap((r) => receiver.decodeTraces(r));
      const serverSpan = spans.find((s) => s.kind === 2 && s.name.includes("/api/ping"));
      const clientSpan = spans.find((s) => s.kind === 3);
      expect(serverSpan).toBeDefined();
      expect(clientSpan).toBeDefined();
      expect(clientSpan!.traceId).toBe(serverSpan!.traceId);
    },
    30_000,
  );

  it(
    "POST /_m/a (through the literal %5Fm folder) is forwarded to Umami -- confirms the %5F escape on Next.js 16",
    async () => {
      const body = JSON.stringify({ payload: { url: "/", website: "placeholder" } });
      // The `Origin` must match what Next's own Route Handler sees as this request's logical
      // URL, which is "http://localhost:<port>" -- Next's server normalizes the request's own
      // host to "localhost" internally for route matching even when bound to 127.0.0.1 with
      // `-H` (confirmed empirically: a same-origin POST with `Origin: http://127.0.0.1:<port>`
      // against a server listening on 127.0.0.1 was rejected, while "localhost" was accepted).
      const response = await postWithOrigin(`http://127.0.0.1:${port}/_m/a`, `http://localhost:${port}`, body, "application/json");
      expect(response.status).toBe(204);

      const reqs = await receiver.waitFor((rs) => rs.some((r) => r.path === "/api/send"), 15_000);
      const forwarded = reqs.find((r) => r.path === "/api/send");
      expect(forwarded).toBeDefined();
      const parsed = JSON.parse(forwarded!.body.toString("utf8")) as { payload: { website: string } };
      expect(parsed.payload.website).toBe("fixture-site"); // the server's own id, not the visitor-supplied placeholder
    },
    30_000,
  );
});

describe("amiracle-next-build: source maps (brief Task 6 Step 1, controller ruling R15)", () => {
  let receiver: Receiver;
  const staticDir = join(FIXTURE_DIR, ".next", "static");
  const serverDir = join(FIXTURE_DIR, ".next", "server");

  function sourcemapEnv(release: string): Record<string, string> {
    return {
      SENTRY_AUTH_TOKEN: "test-token",
      SENTRY_URL: receiver.url,
      SENTRY_ORG: "amiracle",
      SENTRY_PROJECT: "next-fixture",
      AMIRACLE_RELEASE: release,
    };
  }

  beforeAll(async () => {
    receiver = await startReceiver();
  });

  afterAll(async () => {
    await receiver?.stop();
  });

  describe.each([
    { label: "webpack", extraArgs: ["--webpack"] },
    { label: "Turbopack (default)", extraArgs: [] as string[] },
  ])("under $label", ({ extraArgs }) => {
    it(
      "build succeeds, uploads via chunk-upload/assemble, deletes every .map under .next/static, leaves .next/server alone, and the .map is not servable",
      async () => {
        receiver.requests.length = 0;
        receiver.artifactManifests.length = 0;
        const release = `1.2.3-${extraArgs.length > 0 ? "webpack" : "turbopack"}`;

        const result = await runAmiracleNextBuild(sourcemapEnv(release), extraArgs);
        expect(result.code).toBe(0);

        // The receiver saw chunk-upload/assemble traffic for this release (controller ruling
        // R15's test list): the capability probe, at least one assemble request carrying this
        // release's version, and at least one actual chunk upload (not just a "state: ok" probe
        // that found everything already known -- this receiver instance starts with no known
        // chunks, so the first assemble always reports them missing).
        const chunkProbe = receiver.requests.find((r) => r.method === "GET" && r.path.includes("/chunk-upload/"));
        expect(chunkProbe).toBeDefined();
        const assembleRequests = receiver.requests.filter((r) => r.method === "POST" && r.path.includes("/assemble/"));
        expect(assembleRequests.length).toBeGreaterThan(0);
        for (const req of assembleRequests) {
          expect(JSON.parse(req.body.toString("utf8"))).toMatchObject({ version: release });
        }
        const chunkUploads = receiver.requests.filter((r) => r.method === "POST" && r.path.includes("/chunk-upload/"));
        expect(chunkUploads.length).toBeGreaterThan(0);
        for (const req of chunkUploads) {
          expect(req.authorization).toBe("Bearer test-token");
        }

        // The receiver actually reassembled the uploaded bundle (every chunk it named, in
        // order) and parsed its manifest -- not just that *some* bytes arrived at *a* URL
        // (Task 6 review, finding 1): every recorded file's own `url` starts with
        // `~/_next/static/` (single "static", matching the real public URL space, never
        // "static/static"), and at least one `.js`/`.js.map` pair shares a debug id.
        expect(receiver.artifactManifests.length).toBeGreaterThan(0);
        const manifest = receiver.artifactManifests[receiver.artifactManifests.length - 1]!;
        expect(manifest.release).toBe(release);
        const uploadedFiles = Object.values(manifest.files);
        expect(uploadedFiles.length).toBeGreaterThan(0);
        for (const file of uploadedFiles) {
          expect(file.url.startsWith("~/_next/static/")).toBe(true);
          expect(file.url).not.toContain("static/static");
        }
        // Pair by DEBUG ID, which is what GlitchTip resolves by. Not by file name: Turbopack
        // (Next 16) names each `.js.map` with its own content hash (`0nnd6y42c5rf0.js.map` belongs
        // to `00zub8-q85e0t.js`), and also emits a map that no shipped script references, which
        // carries no debug id. Every map that has a debug id must have its script uploaded too,
        // or errors in that script could not be resolved to source.
        const maps = uploadedFiles.filter((f) => f.url.endsWith(".js.map"));
        const scriptIds = new Set(uploadedFiles.filter((f) => f.url.endsWith(".js")).map((f) => f.headers?.["debug-id"]).filter(Boolean));
        const mapIds = maps.map((m) => m.headers?.["debug-id"]).filter(Boolean);
        expect(mapIds.length).toBeGreaterThan(0);
        for (const id of mapIds) expect(scriptIds.has(id)).toBe(true);

        // No `.map` survives under `.next/static` -- single "static", matching the real public
        // URL space (`~/_next/static/...`), not "static/static".
        expect(existsSync(staticDir)).toBe(true);
        expect(findMapFiles(staticDir)).toEqual([]);
        const jsFiles = findFiles(staticDir, ".js");
        expect(jsFiles.length).toBeGreaterThan(0); // the JS chunks themselves are untouched

        // `.next/server` is never touched by this wrapper -- it has no `.map` files of its own
        // either way (Next does not emit them there without `productionBrowserSourceMaps`
        // affecting that directory), so the meaningful check is that the directory itself (and
        // its own build output) is still there, not emptied out by an over-broad cleanup.
        expect(existsSync(serverDir)).toBe(true);
        expect(readdirSync(serverDir).length).toBeGreaterThan(0);

        // A request for the (now-deleted) `.map` through a real `next start` 404s -- it was
        // never served publicly for even one request window.
        const port = await getFreePort();
        const serverProcess = await startNextServer(port, {});
        try {
          const sampleJs = jsFiles[0]!;
          const publicPath = "/_next/static/" + sampleJs.slice(staticDir.length + 1).split(sep).join("/");
          const response = await fetch(`http://127.0.0.1:${port}${publicPath}.map`);
          await response.body?.cancel().catch(() => undefined);
          expect(response.status).toBe(404);
        } finally {
          await stopProcess(serverProcess);
        }
      },
      BUILD_TIMEOUT_MS + SERVER_READY_TIMEOUT_MS,
    );
  });

  it(
    "without SENTRY_AUTH_TOKEN/SENTRY_URL/AMIRACLE_RELEASE, the build succeeds, nothing is uploaded, no maps are emitted, and one warning names what is missing",
    async () => {
      receiver.requests.length = 0;
      const result = await runAmiracleNextBuild({});
      expect(result.code).toBe(0);
      expect(receiver.requests).toEqual([]);
      expect(existsSync(staticDir)).toBe(true);
      expect(findMapFiles(staticDir)).toEqual([]);
      // `line.startsWith`, not `line.includes`: Next's own "multiple lockfiles" warning
      // incidentally contains the literal substring "AMiracle.Monitoring" (it is the repo's own
      // directory name, embedded in the absolute path it prints) -- this package's own log lines
      // all use this exact prefix, so matching on that (not just the substring anywhere) is what
      // actually distinguishes them.
      const warnings = result.output.split("\n").filter((line) => line.startsWith("AMiracle.Monitoring:"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/SENTRY_AUTH_TOKEN/);
      expect(warnings[0]).toMatch(/SENTRY_URL/);
      expect(warnings[0]).toMatch(/AMIRACLE_RELEASE/);
    },
    BUILD_TIMEOUT_MS,
  );

  it(
    "a failing upload (receiver 500s) still lets the build succeed, still deletes the maps, and prints one warning",
    async () => {
      receiver.requests.length = 0;
      receiver.simulateUploadFailure = true;
      try {
        const result = await runAmiracleNextBuild(sourcemapEnv("1.2.3-fails"));
        expect(result.code).toBe(0);
        expect(existsSync(staticDir)).toBe(true);
        expect(findMapFiles(staticDir)).toEqual([]);
        const warnings = result.output.split("\n").filter((line) => line.includes("AMiracle.Monitoring: source map upload failed"));
        expect(warnings).toHaveLength(1);
      } finally {
        receiver.simulateUploadFailure = false;
      }
    },
    BUILD_TIMEOUT_MS,
  );

  it(
    "plain `next build` (no wrapper): no maps emitted, config unchanged",
    async () => {
      receiver.requests.length = 0;
      await runNextBuild(sourcemapEnv("1.2.3-unwrapped")); // AMIRACLE_SOURCEMAPS is never set by withAMiracle itself
      expect(receiver.requests).toEqual([]);
      expect(existsSync(staticDir)).toBe(true);
      expect(findMapFiles(staticDir)).toEqual([]);
    },
    BUILD_TIMEOUT_MS,
  );

  it(
    "a positional project directory argument resolves .next/static from THAT project, not cwd (controller ruling R17, finding 3)",
    async () => {
      // `cwd` is a throwaway, two-levels-deep subdirectory of the fixture with no `node_modules`
      // of its own -- `next`/`@sentry/cli` still resolve correctly (Node's own module resolution
      // walks upward to the fixture's real `node_modules`), but `cwd` itself is NOT the project
      // directory. The positional argument (`../..`) is what actually points back at the
      // fixture; if this wrapper only ever looked at `cwd/.next/static` (ignoring the argument
      // entirely), it would find nothing to upload, clean nothing, and the fixture's own real
      // `.next/static` (built from a directory other than `cwd`) would still end up with
      // publicly-served `.map` files. (A cross-`node_modules`-tree setup -- a different `cwd`
      // with its OWN separate `next`/`react` install, the way a real monorepo root might hoist
      // them -- was tried first and hit an unrelated "two React copies loaded at once" prerender
      // crash; this nested-but-same-tree setup isolates the one thing this test actually needs
      // to prove.)
      const probeCwd = join(FIXTURE_DIR, ".probe-cwd", "nested");
      mkdirSync(probeCwd, { recursive: true });
      try {
        receiver.requests.length = 0;
        receiver.artifactManifests.length = 0;
        const release = "1.2.3-project-dir";
        const result = await runAmiracleNextBuild(sourcemapEnv(release), ["../..", "--webpack"], probeCwd);
        expect(result.code).toBe(0);
        expect(existsSync(staticDir)).toBe(true);
        expect(findMapFiles(staticDir)).toEqual([]);
        expect(findFiles(staticDir, ".js").length).toBeGreaterThan(0);
        expect(receiver.artifactManifests.length).toBeGreaterThan(0);
        const manifest = receiver.artifactManifests[receiver.artifactManifests.length - 1]!;
        expect(manifest.release).toBe(release);
      } finally {
        rmSync(join(FIXTURE_DIR, ".probe-cwd"), { recursive: true, force: true });
      }
    },
    BUILD_TIMEOUT_MS,
  );

  it(
    "a custom distDir (the project's own next.config `distDir`) is resolved from that project's Next config, not assumed to be .next (controller ruling R17, finding 3)",
    async () => {
      const customDistDir = join(FIXTURE_DIR, "build");
      try {
        receiver.requests.length = 0;
        receiver.artifactManifests.length = 0;
        const release = "1.2.3-custom-distdir";
        const result = await runAmiracleNextBuild({ ...sourcemapEnv(release), AMIRACLE_TEST_FIXTURE_DIST_DIR: "build" }, ["--webpack"]);
        expect(result.code).toBe(0);
        const customStaticDir = join(customDistDir, "static");
        expect(existsSync(customStaticDir)).toBe(true);
        expect(findMapFiles(customStaticDir)).toEqual([]);
        expect(findFiles(customStaticDir, ".js").length).toBeGreaterThan(0);
        expect(receiver.artifactManifests.length).toBeGreaterThan(0);
        const manifest = receiver.artifactManifests[receiver.artifactManifests.length - 1]!;
        expect(manifest.release).toBe(release);
      } finally {
        rmSync(customDistDir, { recursive: true, force: true });
      }
    },
    BUILD_TIMEOUT_MS,
  );
});

function findMapFiles(dir: string): string[] {
  return findFiles(dir, ".map");
}

function findFiles(dir: string, suffix: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...findFiles(full, suffix));
    else if (entry.endsWith(suffix)) out.push(full);
  }
  return out;
}
