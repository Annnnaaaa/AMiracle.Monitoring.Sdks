// Unit-level tests for withAMiracle's own config-shaping logic (src/next/config.ts), without a
// real `next build`: whether it touches the config at all, and exactly what it changes when it
// does. Controller ruling R15 (Task 6 review) made this file's job trivial on purpose --
// `withAMiracle` only ever flips `productionBrowserSourceMaps` on, gated on
// `AMIRACLE_SOURCEMAPS=1` (set by the `amiracle-next-build` wrapper, never by an app directly),
// and never adds a `webpack` key -- the slower, real end-to-end proof that the wrapper's own
// upload reaches GlitchTip and that `.map` files are not served publicly is
// test/next/fixture.test.ts's "amiracle-next-build: source maps" describe block.

import { afterEach, describe, expect, it } from "vitest";
import { withAMiracle } from "../../src/next/config.js";

afterEach(() => {
  delete process.env["AMIRACLE_SOURCEMAPS"];
});

describe("withAMiracle: inert without AMIRACLE_SOURCEMAPS=1 (global constraints)", () => {
  it("returns the exact same config object, unchanged, when the env var is absent", () => {
    const input = { reactStrictMode: true, basePath: "/app" };
    expect(withAMiracle(input)).toBe(input);
  });

  it("returns the exact same config object, unchanged, for any value other than the literal string '1'", () => {
    const input = { reactStrictMode: true };
    for (const value of ["true", "0", "yes", ""]) {
      process.env["AMIRACLE_SOURCEMAPS"] = value;
      expect(withAMiracle(input)).toBe(input);
    }
  });

  it("never adds a webpack key -- Turbopack refuses to build at all if it sees one with no matching turbopack config", () => {
    const input = {};
    const output = withAMiracle(input);
    expect(output).not.toHaveProperty("webpack");
  });
});

describe("withAMiracle: with AMIRACLE_SOURCEMAPS=1 set (amiracle-next-build's own signal)", () => {
  it("returns a new object with productionBrowserSourceMaps:true, every other key unchanged, and still no webpack key", () => {
    process.env["AMIRACLE_SOURCEMAPS"] = "1";
    const input = { reactStrictMode: true, basePath: "/app" };
    const output = withAMiracle(input);

    expect(output).not.toBe(input);
    expect(output.reactStrictMode).toBe(true);
    expect(output.basePath).toBe("/app");
    expect(output.productionBrowserSourceMaps).toBe(true);
    expect(output).not.toHaveProperty("webpack");
  });

  it("does not disturb an existing productionBrowserSourceMaps:false by re-reading it -- it always turns it on", () => {
    process.env["AMIRACLE_SOURCEMAPS"] = "1";
    const output = withAMiracle({ productionBrowserSourceMaps: false });
    expect(output.productionBrowserSourceMaps).toBe(true);
  });
});
