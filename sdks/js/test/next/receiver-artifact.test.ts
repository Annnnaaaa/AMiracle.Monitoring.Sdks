// A fast, focused test of test/support/otlp-receiver.ts's own artifact-bundle reassembly (Task 6
// review, finding 1): runs the real, pinned `@sentry/cli` binary against a couple of throwaway
// files -- no `next build` involved at all, so this stays quick -- and asserts the receiver
// actually reconstructed what was uploaded, not just that *some* bytes arrived. The slower,
// real-world proof (the same assertions, against a real Next.js build's own output, under both
// bundlers) is test/next/fixture.test.ts's "amiracle-next-build: source maps" describe block.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startReceiver, type Receiver } from "../support/otlp-receiver.js";

async function runSentryCli(args: string[], env: Record<string, string | undefined>): Promise<void> {
  const { SentryCli } = await import("@sentry/cli");
  return new Promise((resolve, reject) => {
    const proc = spawn(SentryCli.getPath(), args, { env: { ...process.env, ...env }, stdio: "pipe" });
    let output = "";
    proc.stdout.on("data", (c: Buffer) => (output += c.toString("utf8")));
    proc.stderr.on("data", (c: Buffer) => (output += c.toString("utf8")));
    proc.on("error", reject);
    proc.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`sentry-cli ${args.join(" ")} exited ${code}\n${output}`))));
  });
}

let receiver: Receiver | undefined;
let tmpDir: string | undefined;

afterEach(async () => {
  await receiver?.stop();
  receiver = undefined;
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = undefined;
});

describe("otlp-receiver: artifact bundle reassembly (Task 6 review, finding 1)", () => {
  it(
    "reconstructs the uploaded artifact bundle and exposes manifest URLs as ~/_next/static/... with a single 'static'",
    async () => {
      receiver = await startReceiver();
      tmpDir = mkdtempSync(join(tmpdir(), "amiracle-artifact-"));
      const chunksDir = join(tmpDir, "chunks");
      mkdirSync(chunksDir);
      writeFileSync(join(chunksDir, "a.js"), "console.log(1);\n//# sourceMappingURL=a.js.map\n");
      writeFileSync(join(chunksDir, "a.js.map"), JSON.stringify({ version: 3, file: "a.js", sources: ["a.js"], names: [], mappings: "AAAA" }));

      await runSentryCli(["sourcemaps", "inject", chunksDir], {});
      await runSentryCli(["sourcemaps", "upload", "--url-prefix", "~/_next/static", "--release", "1.0.0-receiver-test", chunksDir], {
        SENTRY_URL: receiver.url,
        SENTRY_AUTH_TOKEN: "test-token",
        SENTRY_ORG: "amiracle",
        SENTRY_PROJECT: "receiver-test",
      });

      expect(receiver.artifactManifests.length).toBeGreaterThan(0);
      const manifest = receiver.artifactManifests[receiver.artifactManifests.length - 1]!;
      expect(manifest.release).toBe("1.0.0-receiver-test");

      const files = Object.values(manifest.files);
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        expect(file.url.startsWith("~/_next/static/")).toBe(true);
        expect(file.url).not.toContain("static/static");
      }

      const jsFile = files.find((f) => f.url.endsWith(".js"));
      const mapFile = files.find((f) => f.url.endsWith(".js.map"));
      expect(jsFile).toBeDefined();
      expect(mapFile).toBeDefined();
      expect(jsFile!.headers?.["debug-id"]).toBeDefined();
      expect(mapFile!.headers?.["debug-id"]).toBe(jsFile!.headers?.["debug-id"]); // same debug id links the pair
    },
    30_000,
  );
});
