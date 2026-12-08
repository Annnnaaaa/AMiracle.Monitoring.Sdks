import { execSync } from "node:child_process";
import type { TestProject } from "vitest/node";

// Builds dist/ once, before any test file starts, and again before every watch-mode rerun. The
// edge bundle, the bundle sizes and the Next.js fixture all read dist/; a build inside one file's
// beforeAll wipes dist/ (tsup cleans it) while another file's `next build` is resolving the
// package, so that build fails at random. Building here also keeps those tests on a dist/ that
// matches the source, never a stale one.
const build = (): void => {
  execSync("npm run build", { cwd: process.cwd(), stdio: "pipe" });
};

export default function setup(project: TestProject): void {
  build();
  project.onTestsRerun(build);
}
