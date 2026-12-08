// `resolveProjectDir` and `resolveStaticDir` (src/cli/amiracle-next-build.ts, controller ruling
// R17, finding 3): a positional project-directory argument (`amiracle-next-build ./web`) or a
// custom `distDir` must not leave the wrapper looking in `cwd/.next/static` by default --
// nothing would be uploaded, and the real `.map` files it never found would stay public. Fast,
// pure-logic coverage of the argument parsing itself; the slower, real end-to-end proof (an
// actual build, actual upload, actual cleanup, in the right directory) is
// test/next/fixture.test.ts's own "positional project directory" and "custom distDir" cases.

import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveProjectDir, resolveStaticDir } from "../../src/cli/build-wrapper.js";

// Absolute on whichever platform runs the tests ("D:\some\…" on Windows, "/some/…" elsewhere).
const CWD = resolve("/some", "monorepo", "root");

describe("resolveProjectDir", () => {
  it("defaults to cwd when there is no positional argument at all", () => {
    expect(resolveProjectDir([], CWD)).toBe(CWD);
    expect(resolveProjectDir(["--webpack"], CWD)).toBe(CWD);
  });

  it("resolves a relative positional argument against cwd", () => {
    expect(resolveProjectDir(["apps/web"], CWD)).toBe(join(CWD, "apps/web"));
    expect(resolveProjectDir(["--webpack", "apps/web"], CWD)).toBe(join(CWD, "apps/web"));
    expect(resolveProjectDir(["apps/web", "--webpack"], CWD)).toBe(join(CWD, "apps/web"));
  });

  it("returns an absolute positional argument unchanged", () => {
    const absolute = resolve("/elsewhere", "app");
    expect(resolveProjectDir([absolute, "--webpack"], CWD)).toBe(absolute);
  });

  it("skips the value a value-flag consumes, so that value is never mistaken for the project dir", () => {
    // `--experimental-build-mode generate ./web` -- "generate" belongs to the flag right before
    // it, not a second positional argument; "./web" is the real one.
    expect(resolveProjectDir(["--experimental-build-mode", "generate", "apps/web"], CWD)).toBe(join(CWD, "apps/web"));
  });

  it("takes the FIRST non-flag argument, ignoring any that come after it", () => {
    expect(resolveProjectDir(["apps/web", "apps/other"], CWD)).toBe(join(CWD, "apps/web"));
  });
});

describe("resolveStaticDir", () => {
  it("defaults to <projectDir>/.next/static when the project has no custom distDir", async () => {
    const projectDir = join(process.cwd(), "test", "fixtures", "next-app");
    const staticDir = await resolveStaticDir(process.cwd(), projectDir);
    expect(staticDir).toBe(join(projectDir, ".next", "static"));
  });

  it("still resolves the default .next/static for a project directory that does not exist yet -- Next's own config loader is lenient about that (confirmed directly: it does not throw), and a nonexistent directory fails loudly on its own once `next build` itself runs against it", async () => {
    const projectDir = join(process.cwd(), "test", "fixtures", "does-not-exist-at-all");
    const staticDir = await resolveStaticDir(process.cwd(), projectDir);
    expect(staticDir).toBe(join(projectDir, ".next", "static"));
  });
});
