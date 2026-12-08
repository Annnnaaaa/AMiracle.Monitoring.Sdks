// `amiracle-next-build [args passed to next build]`: a builder-agnostic wrapper, run in place of
// `next build` (controller ruling R15, Task 6 review). It is a plain Node CLI, never imported by
// app code and never bundled by Next's own bundler (Turbopack/webpack) -- the `@sentry/cli`
// binary this invokes stays entirely out of the app's own build graph, which is exactly what
// broke the previous (webpack-plugin-based) design under Turbopack and what broke the one before
// that (an `@sentry/cli` JS import inside `withAMiracle`) under Turbopack's edge-instrumentation
// bundling (see src/next/config.ts's header comment, and this task's report, for both).
//
// Sequence:
//  1. Resolve the project directory the same way `next build` itself does (the first positional
//     argument, if any; `cwd` otherwise -- controller ruling R17), and that project's own
//     `distDir` from its resolved Next.js config (Next's own loader, never a hardcoded
//     `.next/static`-under-`cwd` guess -- a positional project dir or a custom `distDir` would
//     otherwise make this wrapper look in the wrong place entirely, uploading nothing while the
//     real `.map` files it never found stay public).
//  2. Resolve the required settings (`SENTRY_AUTH_TOKEN`, `SENTRY_URL`, `AMIRACLE_RELEASE`). Any
//     missing -- or the `distDir` lookup in (1) failing outright -- is one warning naming the
//     problem, and `next build` runs WITHOUT `AMIRACLE_SOURCEMAPS` set (global constraints:
//     "inert without configuration"; never default to sentry.io or an "unknown" release -- a
//     silent wrong destination is worse than no upload at all).
//  3. Run `next build <args>` (whichever bundler the app's own `next.config` and flags choose --
//     this wrapper does not care) with `AMIRACLE_SOURCEMAPS=1` in its env when (2) found
//     everything it needs; `withAMiracle` (src/next/config.ts) is the only thing that reads that
//     variable, and only turns `productionBrowserSourceMaps` on -- it still never touches
//     `webpack`.
//  4. On a successful build, with sourcemaps enabled: run the real, pinned `@sentry/cli` binary
//     (resolved via its own `getPath()`, never `import`ed as a runtime API -- "invoked out of
//     process") twice: `sourcemaps inject <distDir>/static` (writes debug ids into the emitted JS
//     and its `.map` files), then `sourcemaps upload --url-prefix ~/_next/static --release
//     $AMIRACLE_RELEASE <distDir>/static` (the chunk-upload + artifact-bundle-assemble protocol,
//     which GlitchTip implements -- confirmed against a mock server, see this task's report, and
//     against test/next/fixture.test.ts's own receiver). A failed upload (bad token, GlitchTip
//     unreachable, a non-2xx response) is one warning; it never fails the build.
//  5. In a `finally`: every `.map` file under `<distDir>/static` is deleted -- whether or not the
//     build or the upload succeeded (global constraints: a source map is never served publicly).
//     `<distDir>/server` is never touched (not publicly served either way, and still useful
//     locally). A `SIGINT`/`SIGTERM` delivered at any point (the `next build` child still
//     running, or the `sentry-cli` upload still running) runs this same cleanup before this
//     process exits -- the build/upload's own `finally` above never gets a chance to run if the
//     signal kills this process outright, which is exactly what controller ruling R17 is for.
//  6. Exits with `next build`'s own exit code (130/143 on a forwarded `SIGINT`/`SIGTERM`
//     instead) -- an upload problem never changes whether the build itself is considered to
//     have succeeded. The one exception: a `.map` that could not be deleted in (5) (anything but
//     ENOENT -- e.g. EPERM/EBUSY from a Windows antivirus or indexer lock) is one error naming the
//     paths and exit code 1 even after a successful build, since that map could otherwise ship
//     publicly unnoticed (Task 6 review, round 4).

import { createRequire } from "node:module";
import { spawn, type ChildProcess } from "node:child_process";
import { readdir, rm, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const REQUIRED_VARS = ["SENTRY_AUTH_TOKEN", "SENTRY_URL", "AMIRACLE_RELEASE"] as const;

// `next build`'s own CLI flags that take a value (see `next build --help`) -- needed so the
// positional project-directory argument isn't confused with one of these flags' own value.
// Boolean flags (`--webpack`, `--debug`, ...) need no entry here; only ones that consume the
// NEXT token do.
const NEXT_BUILD_VALUE_FLAGS = new Set(["--experimental-build-mode", "--experimental-upload-trace", "--debug-build-paths"]);

export function nonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * The project directory `next build <args>` itself resolves: the first argument that is not a
 * flag and is not the value a preceding value-flag consumes, or `cwd` when there is none.
 * `--internal-trace [level]`'s value is optional and positional-looking (`all`/`overview`) --
 * skipped here only by also being excluded from the "no leading dash" positional candidacy
 * check is not enough on its own, so it is deliberately left out of
 * `NEXT_BUILD_VALUE_FLAGS`: a bare `next build --internal-trace` (no level given) is the far
 * more common invocation, and guessing wrong there would misidentify an actual project directory
 * argument that happens to follow it. A real `--internal-trace all ./web` is already an unusual
 * enough combination that this wrapper's own `--help` output (if ever added) can call it out.
 */
export function resolveProjectDir(args: string[], cwd: string): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("-")) {
      if (NEXT_BUILD_VALUE_FLAGS.has(arg)) i++; // skip the value this flag consumes
      continue;
    }
    return isAbsolute(arg) ? arg : join(cwd, arg);
  }
  return cwd;
}

function resolveNextBin(cwd: string): string {
  // `createRequire` does not require `package.json` to literally exist at this path -- it only
  // uses it as the resolution base, the same as `node`'s own module resolution starting from a
  // file in `cwd` would. Resolves from `cwd`'s own `node_modules` (the invoking project's own
  // `next`, which is also where a monorepo would hoist it to) -- NOT from `projectDir`, the same
  // way the real `next` CLI binary is already resolved (via PATH/`node_modules/.bin`) before it
  // ever looks at its own positional directory argument.
  const req = createRequire(join(cwd, "package.json"));
  return req.resolve("next/dist/bin/next");
}

/**
 * `<projectDir>/<distDir>/static` -- `distDir` read from that project's own resolved Next.js
 * config (default `".next"`), not assumed. Uses Next's own config loader
 * (`next/dist/server/config.js`'s default export, `loadConfig`) exactly the way `next build`
 * itself resolves `distDir`, so a custom `distDir` (or a project directory this wrapper did not
 * itself default to) is never silently missed. Resolved via `require()` (not a dynamic
 * `import()` of the same CJS file): `next/dist/server/config.js` is compiled CJS, and `require()`
 * gives its `exports.default` directly with no ESM/CJS named-export interop ambiguity to worry
 * about. Throws (never swallowed here -- `main()` decides what a failure means) when the config
 * cannot be loaded at all, e.g. the project directory does not exist.
 */
export async function resolveStaticDir(cwd: string, projectDir: string): Promise<string> {
  const req = createRequire(join(cwd, "package.json"));
  const configModule = req("next/dist/server/config.js") as {
    default: (phase: string, dir: string, opts?: Record<string, unknown>) => Promise<{ distDir: string }>;
  };
  // The literal value of `next/dist/shared/lib/constants.js`'s `PHASE_PRODUCTION_BUILD` --
  // inlined rather than `require()`d a second module just for one stable string constant.
  const PHASE_PRODUCTION_BUILD = "phase-production-build";
  const config = await configModule.default(PHASE_PRODUCTION_BUILD, projectDir, { silent: true });
  return join(projectDir, config.distDir, "static");
}

function runChild(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, runState: RunState): Promise<number> {
  return new Promise((resolve, reject) => {
    const proc: ChildProcess = spawn(command, args, { cwd, env, stdio: "inherit" });
    runState.child = proc;
    proc.on("error", (err) => {
      runState.child = undefined;
      reject(err);
    });
    proc.on("exit", (code) => {
      runState.child = undefined;
      resolve(code ?? 1);
    });
  });
}

async function runSentryCli(cliPath: string, args: string[], cwd: string, runState: RunState): Promise<void> {
  const code = await runChild(cliPath, args, cwd, process.env, runState);
  if (code !== 0) throw new Error(`sentry-cli ${args.join(" ")} exited with code ${code}`);
}

/** The filesystem calls `deleteMapFilesRecursive` makes -- a seam so a test can inject a failure
 *  (EPERM/EBUSY/EACCES) without relying on real OS file locks. */
export interface MapFs {
  readdir: (dir: string) => Promise<string[]>;
  stat: (path: string) => Promise<{ isDirectory(): boolean }>;
  rm: (path: string, opts: { force: boolean }) => Promise<void>;
}

export const defaultMapFs: MapFs = { readdir: (dir) => readdir(dir), stat: (path) => stat(path), rm };

/** What a cleanup run could NOT do: each path (a `.map` file, or a directory that could not be
 *  read/stat'ed, whose `.map` files therefore may still be there) and the error that stopped it.
 *  Empty means every `.map` under the directory is gone. */
export interface CleanupResult {
  failed: { path: string; error: unknown }[];
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/**
 * Deletes every `.map` file under `dir`. ENOENT anywhere (the directory does not exist because the
 * build failed early, or an entry vanished mid-walk because something else removed it) is
 * tolerated -- the file is gone either way. Any other error (EPERM/EBUSY from an antivirus or
 * indexer lock, EACCES on a directory, ...) is collected, the walk keeps going past it so every
 * deletable map is still deleted, and the caller gets the list: a `.map` this could not delete may
 * still be served publicly, so it must never be silent (Task 6 review, round 4).
 */
export async function deleteMapFilesRecursive(dir: string, fs: MapFs = defaultMapFs): Promise<CleanupResult> {
  const result: CleanupResult = { failed: [] };
  await walk(dir, fs, result);
  return result;
}

async function walk(dir: string, fs: MapFs, result: CleanupResult): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    if (!isEnoent(error)) result.failed.push({ path: dir, error });
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    let isDirectory: boolean;
    try {
      isDirectory = (await fs.stat(full)).isDirectory();
    } catch (error) {
      if (!isEnoent(error)) result.failed.push({ path: full, error });
      continue;
    }
    if (isDirectory) {
      await walk(full, fs, result);
    } else if (entry.endsWith(".map")) {
      try {
        await fs.rm(full, { force: true });
      } catch (error) {
        if (!isEnoent(error)) result.failed.push({ path: full, error });
      }
    }
  }
}

const MAX_LISTED_FAILURES = 5;

function warnAboutFailures(result: CleanupResult): void {
  if (result.failed.length === 0) return;
  const listed = result.failed
    .slice(0, MAX_LISTED_FAILURES)
    .map(({ path, error }) => `  ${path} (${(error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? String(error)})`);
  const more = result.failed.length > MAX_LISTED_FAILURES ? [`  ... and ${result.failed.length - MAX_LISTED_FAILURES} more`] : [];
  console.error(
    [
      `AMiracle.Monitoring: ${result.failed.length} source map path(s) could not be deleted and may be served publicly; delete them before deploying:`,
      ...listed,
      ...more,
    ].join("\n"),
  );
}

/** The process exit code once cleanup has settled: `next build`'s own code, except that a
 *  successful build whose `.map` files could not all be deleted exits 1 (never ship public maps
 *  unnoticed). A failed build keeps its own non-zero code. */
export function exitCodeAfterCleanup(buildExitCode: number, result: CleanupResult): number {
  return result.failed.length > 0 && buildExitCode === 0 ? 1 : buildExitCode;
}

export interface RunState {
  /** The currently-running child process (`next build`, or one of the two `sentry-cli`
   *  invocations) -- whichever one a signal should be forwarded to, `undefined` the rest of the
   *  time (including the whole gap between those three). */
  child: ChildProcess | undefined;
  /** Set as soon as it is known (before `next build` even starts, so a signal mid-build still
   *  cleans up whatever `.map` files that build already wrote) -- `undefined` only when
   *  sourcemaps are not enabled for this run at all, in which case there is nothing of this
   *  wrapper's own making to clean up. */
  staticDir: string | undefined;
  /** The single, shared cleanup promise (see `cleanupMaps`). */
  cleanup?: Promise<CleanupResult>;
}

type RemoveMaps = (dir: string) => Promise<CleanupResult>;

/**
 * One idempotent cleanup shared by `main()`'s `finally` and the signal path: the first caller
 * starts the deletion, every later caller awaits that same promise, so the two can never run
 * concurrently (and `process.exit` after a signal only happens once deletion has settled). The
 * promise never rejects; it settles to a `CleanupResult`, and when any `.map` could not be
 * deleted it prints one warning (once, however many callers await it) naming the paths -- the
 * caller then turns that into a non-zero exit code. `remove` is injectable so a test can count
 * how many times deletion actually ran, or inject a failure.
 */
export function cleanupMaps(runState: RunState, remove: RemoveMaps = deleteMapFilesRecursive): Promise<CleanupResult> {
  const staticDir = runState.staticDir;
  if (!staticDir) return Promise.resolve({ failed: [] });
  runState.cleanup ??= remove(staticDir)
    .catch((error: unknown): CleanupResult => ({ failed: [{ path: staticDir, error }] }))
    .then((result) => {
      warnAboutFailures(result);
      return result;
    });
  return runState.cleanup;
}

/**
 * Forwards `signal` to whichever child is currently running, waits for it to actually exit (a
 * killed child's own cleanup, if any, still gets to run -- this wrapper does not race it), then
 * deletes every `.map` file under `runState.staticDir` the same way the normal `finally` path
 * does, and returns the conventional shell exit code for the signal (130/143) for the caller to
 * exit with. Exported, and deliberately returns a code instead of calling `process.exit` itself,
 * so a test can call this directly and assert on its effects without taking down the test runner
 * -- see test/next/*.test.ts's own comment on why that is how this is tested on Windows, where a
 * real `SIGINT`/`SIGTERM` cannot be reliably delivered to an arbitrary child process at all.
 */
export async function performSignalCleanup(
  signal: "SIGINT" | "SIGTERM",
  runState: RunState,
  remove: RemoveMaps = deleteMapFilesRecursive,
): Promise<number> {
  const child = runState.child;
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill(signal);
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  }
  // A deletion failure is already reported by cleanupMaps's warning; the exit code stays the
  // signal's own (still non-zero either way).
  await cleanupMaps(runState, remove);
  return signal === "SIGINT" ? 130 : 143;
}

function installSignalHandlers(runState: RunState): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      performSignalCleanup(signal, runState)
        .then((code) => process.exit(code))
        .catch((error: unknown) => {
          console.error(error);
          process.exit(1);
        });
    });
  }
}

export async function main(): Promise<void> {
  const runState: RunState = { child: undefined, staticDir: undefined };
  installSignalHandlers(runState);

  const args = process.argv.slice(2);
  const cwd = process.cwd();
  const projectDir = resolveProjectDir(args, cwd);

  const missing = REQUIRED_VARS.filter((name) => !nonEmpty(process.env[name]));
  let sourcemapsEnabled = missing.length === 0;
  let staticDir: string | undefined;

  if (sourcemapsEnabled) {
    try {
      staticDir = await resolveStaticDir(cwd, projectDir);
      runState.staticDir = staticDir; // known before the build even starts -- see RunState's own doc comment
    } catch (error) {
      sourcemapsEnabled = false;
      console.warn(
        `AMiracle.Monitoring: could not determine the Next.js distDir for '${projectDir}' (${(error as Error).message}); building without source maps.`,
      );
    }
  }

  if (!sourcemapsEnabled && missing.length > 0) {
    console.warn(`AMiracle.Monitoring: source maps are not uploaded (missing ${missing.join(", ")}); building without them.`);
  }

  const buildEnv: NodeJS.ProcessEnv = { ...process.env };
  if (sourcemapsEnabled) buildEnv["AMIRACLE_SOURCEMAPS"] = "1";

  const nextBin = resolveNextBin(cwd);
  const buildExitCode = await runChild(process.execPath, [nextBin, "build", ...args], cwd, buildEnv, runState);

  let cleanupResult: CleanupResult = { failed: [] };
  if (sourcemapsEnabled && staticDir) {
    try {
      if (buildExitCode === 0) {
        const cliPath = await resolveSentryCliPath();
        const release = process.env["AMIRACLE_RELEASE"]!;
        await runSentryCli(cliPath, ["sourcemaps", "inject", staticDir], cwd, runState);
        await runSentryCli(cliPath, ["sourcemaps", "upload", "--url-prefix", "~/_next/static", "--release", release, staticDir], cwd, runState);
      }
    } catch (error) {
      // Never fail the build over telemetry (global constraints): a bad token, an unreachable
      // GlitchTip, or any other upload failure is a warning, not a build error.
      console.warn(`AMiracle.Monitoring: source map upload failed (${(error as Error).message}); continuing without it.`);
    } finally {
      // `.map` files are never served publicly (global constraints), whether or not the build or
      // the upload above actually succeeded.
      cleanupResult = await cleanupMaps(runState);
    }
  }

  process.exitCode = exitCodeAfterCleanup(buildExitCode, cleanupResult);
}

/** Resolves the real `sentry-cli` binary path via `@sentry/cli`'s own platform resolution
 *  (`getPath()`, a static lookup -- not an instance, and not its `execute()`/`releases.*`
 *  wrapper API, which this file deliberately avoids: the point is to run the real CLI as its own
 *  OS process, not to go through its JS-side HTTP client). */
async function resolveSentryCliPath(): Promise<string> {
  const { SentryCli } = await import("@sentry/cli");
  return SentryCli.getPath();
}
