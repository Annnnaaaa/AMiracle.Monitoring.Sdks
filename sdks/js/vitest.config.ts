import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // Browser/script-entry tests (Task 4) opt into happy-dom themselves via a per-file
    // `// @vitest-environment happy-dom` docblock (this vitest version has no
    // `environmentMatchGlobs`); every other test keeps the default "node" environment above.
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/global-setup.ts"],
    // The real-pipeline case in otlp-json.test.ts needs the native OTel Collector and
    // OpenObserve binaries (OTELCOL_BIN, OPENOBSERVE_BIN); it is a network round trip
    // against a locally started stack, not a parallel-safe unit test.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
