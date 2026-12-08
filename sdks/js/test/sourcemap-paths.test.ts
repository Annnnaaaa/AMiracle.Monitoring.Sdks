// The published package ships its source maps. tsup's CommonJS pass writes the absolute path of
// the build folder into them ("sources" and "file"), so a package built on a developer's machine
// would carry that machine's user and folder names. Every path in a map must be relative.
// dist/ is built by test/global-setup.ts before any test file runs.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const dist = path.resolve(__dirname, "..", "dist");
const isAbsolute = (p: string): boolean => path.isAbsolute(p) || path.win32.isAbsolute(p) || /^[A-Za-z]:/.test(p);

describe("source maps", () => {
  const maps = readdirSync(dist).filter((f) => f.endsWith(".map"));

  it("exist (the build ran)", () => {
    expect(maps.length).toBeGreaterThan(0);
  });

  it("hold no absolute path in sources or file", () => {
    const offenders: string[] = [];
    for (const f of maps) {
      const map = JSON.parse(readFileSync(path.join(dist, f), "utf8")) as { sources?: string[]; file?: string };
      for (const s of map.sources ?? []) if (isAbsolute(s)) offenders.push(`${f}: source ${s}`);
      if (map.file && isAbsolute(map.file)) offenders.push(`${f}: file ${map.file}`);
    }
    expect(offenders).toEqual([]);
  });

  it("do not contain the build folder anywhere", () => {
    const here = path.resolve(__dirname, "..");
    const needles = [here, here.replaceAll("\\", "/"), here.replaceAll("\\", "\\\\")];
    const hits = maps.filter((f) => {
      const text = readFileSync(path.join(dist, f), "utf8");
      return needles.some((n) => text.includes(n));
    });
    expect(hits).toEqual([]);
  });
});
