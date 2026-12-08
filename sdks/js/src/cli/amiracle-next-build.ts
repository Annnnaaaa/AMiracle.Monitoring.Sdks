#!/usr/bin/env node
// The `amiracle-next-build` bin: side-effect only. All logic lives in ./build-wrapper.ts (which
// tests import). Running `main()` unconditionally here -- rather than guarding on
// `import.meta.url === process.argv[1]` -- is what keeps this working when npm runs the bin
// through the `node_modules/.bin` symlink on Linux/macOS, where `argv[1]` is the symlink path
// and `import.meta.url` the resolved real one (Task 6 review, round 3).
import { main } from "./build-wrapper.js";

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
