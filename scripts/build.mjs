// Compile src/ to dist/ and make the two bins executable. dist/ is rebuilt from scratch so a
// deleted source never survives as a stale file in the published package.
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
rmSync(join(root, "dist"), { recursive: true, force: true });
execFileSync(process.execPath, [tsc, "-p", join(root, "tsconfig.json")], { stdio: "inherit" });
for (const bin of ["cli.js", "mcp.js"]) {
  const path = join(root, "dist", bin);
  if (!readFileSync(path, "utf8").startsWith("#!/usr/bin/env node\n")) {
    throw new Error(`${path} does not start with the node shebang`);
  }
  chmodSync(path, 0o755);
}
