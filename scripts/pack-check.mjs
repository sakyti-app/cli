// The published shape, checked on a real tarball: `npm pack`, then
// 1. the tarball holds the built bins (mode 0755, node shebang), the skill, README and LICENSE,
//    and no sources, tests or node_modules;
// 2. installed into a scratch project, `npx --no-install cli --help`, `sakyti --version` and
//    `sakyti-mcp` (an MCP handshake listing the tools) all run;
// 3. the two documented launches run from an empty directory with a fresh npx cache:
//    `npx -y <package> mcp` (npm picks the `cli` bin, named after the package; the tarball is
//    passed as a `file:` spec) and
//    `npx -y --package=<package> sakyti-mcp`.
// Needs the npm registry for the package's two dependencies.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const scratch = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "sakyti-pack-"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const failures = [];

function check(ok, message) {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
}

function env(cache) {
  return { ...process.env, npm_config_cache: cache, npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false" };
}

/** Start `command args` as an MCP server on stdio and return the tool names it lists. */
function handshake(command, args, cwd, environment) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: { ...environment, SAKYTI_API_KEY: "" }, stdio: ["pipe", "pipe", "pipe"] });
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      resolve({ tools: null, stderr: `${stderr}\n(timed out)` });
    }, 180_000);
    child.stderr.on("data", (d) => (stderr += d));
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
        } else if (message.id === 2) {
          clearTimeout(timer);
          child.kill();
          resolve({ tools: message.result.tools.map((t) => t.name), stderr });
        }
      }
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "pack-check", version: "0" } } })}\n`,
    );
  });
}

try {
  const cache = join(scratch, "npm-cache");
  const [packed] = JSON.parse(
    execFileSync(npm, ["pack", "--json", "--pack-destination", scratch], { cwd: root, env: env(cache), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }),
  );
  const tarball = join(scratch, packed.filename);
  const files = new Map(packed.files.map((f) => [f.path, f]));
  for (const required of ["package.json", "README.md", "LICENSE", "skill/SKILL.md", "dist/cli.js", "dist/mcp.js", "dist/client.js"]) {
    check(files.has(required), `the tarball holds ${required}`);
  }
  for (const bin of ["dist/cli.js", "dist/mcp.js"]) {
    check((files.get(bin)?.mode & 0o777) === 0o755, `${bin} is packed with mode 0755`);
  }
  check(![...files.keys()].some((p) => /^(src|test|scripts|node_modules)\//.test(p)), "the tarball holds no sources, tests, scripts or node_modules");
  check(JSON.stringify(pkg.bin) === JSON.stringify({ cli: "dist/cli.js", sakyti: "dist/cli.js", "sakyti-mcp": "dist/mcp.js" }), "bin maps cli, sakyti and sakyti-mcp");

  const project = join(scratch, "project");
  mkdirSync(project);
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "scratch", private: true }));
  execFileSync(npm, ["install", "--no-audit", "--no-fund", tarball], { cwd: project, env: env(cache), stdio: ["ignore", "ignore", "inherit"] });
  for (const shebang of ["cli.js", "mcp.js"]) {
    const text = readFileSync(join(project, "node_modules", "@sakyti", "cli", "dist", shebang), "utf8");
    check(text.startsWith("#!/usr/bin/env node\n"), `installed dist/${shebang} starts with the node shebang`);
  }
  const help = execFileSync(npx, ["--no-install", "cli", "--help"], { cwd: project, env: env(cache), encoding: "utf8" });
  check(help.includes("Usage: sakyti <command>"), "npx --no-install cli --help prints the usage");
  const version = execFileSync(npx, ["--no-install", "sakyti", "--version"], { cwd: project, env: env(cache), encoding: "utf8" }).trim();
  check(version === pkg.version, `npx --no-install sakyti --version prints ${pkg.version}`);
  const local = await handshake(npx, ["--no-install", "sakyti-mcp"], project, env(cache));
  check(local.tools?.length === 12, `npx --no-install sakyti-mcp lists 12 tools${local.tools ? "" : `: ${local.stderr}`}`);
  const subcommand = await handshake(npx, ["--no-install", "sakyti", "mcp"], project, env(cache));
  check(subcommand.tools?.length === 12, `npx --no-install sakyti mcp lists 12 tools${subcommand.tools ? "" : `: ${subcommand.stderr}`}`);

  const empty = join(scratch, "empty");
  mkdirSync(empty);
  // `file:` makes npm read the tarball as a package spec, as it reads `@sakyti/cli` from the registry.
  const byName = await handshake(npx, ["-y", `file:${tarball}`, "mcp"], empty, env(join(scratch, "npx-cache-1")));
  check(byName.tools?.length === 12, `npx -y <package> mcp lists 12 tools${byName.tools ? "" : `: ${byName.stderr}`}`);
  const byBin = await handshake(npx, ["-y", `--package=${tarball}`, "sakyti-mcp"], empty, env(join(scratch, "npx-cache-2")));
  check(byBin.tools?.length === 12, `npx -y --package=<package> sakyti-mcp lists 12 tools${byBin.tools ? "" : `: ${byBin.stderr}`}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`pack-check: ${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("pack-check: the packed tarball's bins all run");
