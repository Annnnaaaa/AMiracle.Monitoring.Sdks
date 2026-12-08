// Task 6 review, round 3 (finding 1): npm runs a package bin through the `node_modules/.bin`
// symlink on Linux/macOS, where `process.argv[1]` is the symlink and `import.meta.url` the
// resolved real path. The bin used to guard `main()` on those two being equal, so through a
// symlink it silently did nothing and exited 0. The bin is now side-effect only; this runs the
// BUILT bin through a symlink against a fake `next` and asserts the fake `next build` was reached.
// Needs the symlink privilege on Windows; skipped (with the reason) where it cannot be created.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const BIN = join(process.cwd(), "dist", "amiracle-next-build.js");

describe("amiracle-next-build bin through a symlink", () => {
  it("reaches `next build` (main runs) when invoked via a symlinked path", () => {
    const dir = mkdtempSync(join(tmpdir(), "amiracle-bin-"));
    try {
      const link = join(dir, "amiracle-next-build");
      try {
        symlinkSync(BIN, link);
      } catch (error) {
        console.warn(`bin-symlink test skipped: cannot create a symlink here (${(error as Error).message})`);
        return;
      }
      const nextBin = join(dir, "node_modules", "next", "dist", "bin");
      mkdirSync(nextBin, { recursive: true });
      writeFileSync(join(nextBin, "next"), `require("fs").writeFileSync(${JSON.stringify(join(dir, "reached"))}, process.argv.slice(2).join(" "));`);
      writeFileSync(join(dir, "package.json"), "{}");

      const env = { ...process.env };
      for (const k of ["SENTRY_AUTH_TOKEN", "SENTRY_URL", "AMIRACLE_RELEASE"]) delete env[k];
      const result = spawnSync(process.execPath, [link, "--webpack"], { cwd: dir, env, encoding: "utf8" });

      expect(result.status).toBe(0);
      expect(existsSync(join(dir, "reached"))).toBe(true);
      expect(readFileSync(join(dir, "reached"), "utf8")).toBe("build --webpack");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
