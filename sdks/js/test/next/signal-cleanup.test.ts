// `performSignalCleanup` (src/cli/amiracle-next-build.ts, controller ruling R17): a `SIGINT`/
// `SIGTERM` delivered to the wrapper while `next build` or `sentry-cli` is still running must not
// leave `.map` files sitting under `.next/static` -- the wrapper's own `finally` never gets a
// chance to run if the signal kills the process outright before then. Tested by calling the
// exported cleanup function directly, with a real (but trivial) child process standing in for
// the build/upload child, rather than by delivering a real OS signal to the actual wrapper
// process: Windows has no real `SIGINT`/`SIGTERM` semantics for an arbitrary process tree (only
// a genuine Ctrl+C in an attached console reliably reaches a child the way POSIX's signal does),
// so `child.kill("SIGINT"/"SIGTERM")` on this platform just forcefully terminates the target --
// which is exactly the scenario this function has to cope with gracefully, but delivering it
// from a separate *test* process to the *wrapper's own* child two process-hops away is not
// something this platform supports reliably at all. Calling the exported function directly
// proves the actual cleanup logic (kill the active child, wait for it, delete the maps, return
// the right exit code) without depending on that.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupMaps,
  defaultMapFs,
  deleteMapFilesRecursive,
  exitCodeAfterCleanup,
  performSignalCleanup,
  type MapFs,
  type RunState,
} from "../../src/cli/build-wrapper.js";

let tmpDir: string | undefined;

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = undefined;
});

describe("performSignalCleanup", () => {
  it.each(["SIGINT", "SIGTERM"] as const)("forwards %s to the running child, waits for it, and deletes every .map under staticDir", async (signal) => {
    tmpDir = mkdtempSync(join(tmpdir(), "amiracle-signal-"));
    const staticDir = join(tmpDir, "static");
    mkdirSync(join(staticDir, "chunks"), { recursive: true });
    writeFileSync(join(staticDir, "chunks", "a.js"), "console.log(1);");
    writeFileSync(join(staticDir, "chunks", "a.js.map"), "{}");
    writeFileSync(join(staticDir, "b.js.map"), "{}");

    // A trivial, long-running child standing in for `next build`/`sentry-cli` still being in
    // progress when the signal arrives -- it never exits on its own, so if `performSignalCleanup`
    // did not actually kill it and wait, this test would hang instead of passing.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });

    const exitCode = await performSignalCleanup(signal, { child, staticDir });

    expect(exitCode).toBe(signal === "SIGINT" ? 130 : 143);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true); // the child actually terminated

    const remaining = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...remaining(full));
        else out.push(full);
      }
      return out;
    };
    const left = remaining(staticDir);
    expect(left.some((f) => f.endsWith(".map"))).toBe(false); // every .map is gone
    expect(left.some((f) => f.endsWith("a.js"))).toBe(true); // the JS file itself is untouched
  });

  it("with no child running (signal arrives between child processes), still deletes every .map under staticDir", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "amiracle-signal-"));
    const staticDir = join(tmpDir, "static");
    mkdirSync(staticDir, { recursive: true });
    writeFileSync(join(staticDir, "a.js.map"), "{}");

    const exitCode = await performSignalCleanup("SIGINT", { child: undefined, staticDir });

    expect(exitCode).toBe(130);
    expect(readdirSync(staticDir)).toEqual([]);
  });

  it("with no staticDir known yet (sourcemaps never enabled for this run), does nothing but still returns the right code", async () => {
    const exitCode = await performSignalCleanup("SIGTERM", { child: undefined, staticDir: undefined });
    expect(exitCode).toBe(143);
  });
});

describe("shared, single cleanup (Task 6 review, round 3)", () => {
  it("a signal racing main()'s own finally leaves no .map behind and runs the deletion exactly once", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "amiracle-race-"));
    const staticDir = join(tmpDir, "static");
    for (let d = 0; d < 20; d++) {
      mkdirSync(join(staticDir, `dir${d}`), { recursive: true });
      for (let f = 0; f < 25; f++) writeFileSync(join(staticDir, `dir${d}`, `f${f}.js.map`), "{}");
    }
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const runState: RunState = { child, staticDir };
    let deletions = 0;
    const counting = (dir: string): ReturnType<typeof deleteMapFilesRecursive> => {
      deletions++;
      return deleteMapFilesRecursive(dir);
    };

    // The signal path and main()'s finally (cleanupMaps) fire at the same time.
    const [code] = await Promise.all([performSignalCleanup("SIGINT", runState, counting), cleanupMaps(runState, counting)]);

    expect(code).toBe(130);
    expect(deletions).toBe(1);
    const left = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? left(join(dir, e.name)) : [e.name]));
    expect(left(staticDir)).toEqual([]);
  });

  it("deleteMapFilesRecursive tolerates entries vanishing mid-walk", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "amiracle-enoent-"));
    writeFileSync(join(tmpDir, "a.js.map"), "{}");
    writeFileSync(join(tmpDir, "b.js.map"), "{}");
    const results = await Promise.all([deleteMapFilesRecursive(tmpDir), deleteMapFilesRecursive(tmpDir)]);
    expect(readdirSync(tmpDir)).toEqual([]);
    expect(results.map((r) => r.failed)).toEqual([[], []]);
  });
});

describe("map-deletion failures are loud (Task 6 review, round 4)", () => {
  const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: injected`), { code });

  const makeTree = (): string => {
    tmpDir = mkdtempSync(join(tmpdir(), "amiracle-fail-"));
    const staticDir = join(tmpDir, "static");
    mkdirSync(join(staticDir, "chunks"), { recursive: true });
    writeFileSync(join(staticDir, "chunks", "locked.js.map"), "{}");
    writeFileSync(join(staticDir, "chunks", "ok.js.map"), "{}");
    writeFileSync(join(staticDir, "chunks", "ok.js"), "1");
    writeFileSync(join(staticDir, "top.js.map"), "{}");
    return staticDir;
  };

  let errorSpy: ReturnType<typeof vi.spyOn> | undefined;
  afterEach(() => {
    errorSpy?.mockRestore();
    errorSpy = undefined;
  });

  it("a non-ENOENT rm failure: the other maps are still deleted, one warning names the path, exit code 1 after a successful build", async () => {
    const staticDir = makeTree();
    const locked = join(staticDir, "chunks", "locked.js.map");
    const fs: MapFs = {
      ...defaultMapFs,
      rm: async (path, opts) => {
        if (path === locked) throw errno("EPERM");
        return defaultMapFs.rm(path, opts);
      },
    };
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const runState: RunState = { child: undefined, staticDir };

    const result = await cleanupMaps(runState, (dir) => deleteMapFilesRecursive(dir, fs));

    expect(result.failed.map((f) => f.path)).toEqual([locked]);
    expect(readdirSync(join(staticDir, "chunks")).sort()).toEqual(["locked.js.map", "ok.js"]);
    expect(readdirSync(staticDir)).toEqual(["chunks"]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]![0])).toContain(locked);
    expect(exitCodeAfterCleanup(0, result)).toBe(1);
    expect(exitCodeAfterCleanup(2, result)).toBe(2); // a failed build keeps its own code

    // A later caller (main()'s finally after the signal path, or vice versa) gets the same result
    // and does not print the warning a second time.
    expect(await cleanupMaps(runState)).toBe(result);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("a non-ENOENT stat failure (e.g. EACCES) is reported, not silently skipped", async () => {
    const staticDir = makeTree();
    const chunks = join(staticDir, "chunks");
    const fs: MapFs = {
      ...defaultMapFs,
      stat: async (path) => {
        if (path === chunks) throw errno("EACCES");
        return defaultMapFs.stat(path);
      },
    };
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await cleanupMaps({ child: undefined, staticDir }, (dir) => deleteMapFilesRecursive(dir, fs));

    expect(result.failed.map((f) => f.path)).toEqual([chunks]);
    expect(readdirSync(staticDir)).toEqual(["chunks"]); // top.js.map still deleted
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(exitCodeAfterCleanup(0, result)).toBe(1);
  });

  it("the signal path still returns 130/143 when deletion fails, after printing the warning", async () => {
    const staticDir = makeTree();
    const fs: MapFs = { ...defaultMapFs, rm: async () => Promise.reject(errno("EBUSY")) };
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const code = await performSignalCleanup("SIGTERM", { child: undefined, staticDir }, (dir) => deleteMapFilesRecursive(dir, fs));

    expect(code).toBe(143);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]![0])).toMatch(/3 source map/);
  });

  it("a remove function that rejects outright is still reported as a failure, not swallowed", async () => {
    const staticDir = makeTree();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await cleanupMaps({ child: undefined, staticDir }, () => Promise.reject(errno("EIO")));
    expect(result.failed.map((f) => f.path)).toEqual([staticDir]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(exitCodeAfterCleanup(0, result)).toBe(1);
  });

  it("ENOENT during the walk (a file removed concurrently) is tolerated: no warning, exit code unchanged", async () => {
    const staticDir = makeTree();
    const ok = join(staticDir, "chunks", "ok.js.map");
    const chunks = join(staticDir, "chunks");
    let removedDirConcurrently = false;
    const fs: MapFs = {
      ...defaultMapFs,
      stat: async (path) => {
        // Someone else deletes this file between readdir and stat.
        if (path === ok) rmSync(ok, { force: true });
        return defaultMapFs.stat(path);
      },
      readdir: async (path) => {
        // ... and a whole directory vanishes between stat and readdir.
        if (path === chunks && !removedDirConcurrently) {
          removedDirConcurrently = true;
          throw errno("ENOENT");
        }
        return defaultMapFs.readdir(path);
      },
    };
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await cleanupMaps({ child: undefined, staticDir }, (dir) => deleteMapFilesRecursive(dir, fs));
    expect(result.failed).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(exitCodeAfterCleanup(0, result)).toBe(0);

    // The stat-time ENOENT on its own (directory walk not interrupted): also tolerated.
    writeFileSync(ok, "{}");
    const again = await deleteMapFilesRecursive(staticDir, fs);
    expect(again.failed).toEqual([]);
    expect(readdirSync(chunks).sort()).toEqual(["ok.js"]);
  });

  it("a staticDir that does not exist at all (build failed early) is not a failure", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "amiracle-missing-"));
    const result = await deleteMapFilesRecursive(join(tmpDir, "nope"));
    expect(result.failed).toEqual([]);
  });
});
