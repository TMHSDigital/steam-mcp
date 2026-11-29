#!/usr/bin/env node
// Stage the Claude Desktop extension (.mcpb) after `npm run build` (#46):
// mcpb/manifest.json (version taken from package.json), dist/, production
// dependencies, LICENSE, README, and the icon go into mcpb/stage/. The release
// workflow then runs `mcpb pack mcpb/stage steam-mcp.mcpb`.
// Usage: node scripts/pack-mcpb.mjs

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";

const root = new URL("../", import.meta.url);
const stage = new URL("mcpb/stage/", root);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));

if (!existsSync(new URL("dist/index.js", root))) {
  console.error("dist/index.js is missing: run npm run build first.");
  process.exit(1);
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

const manifest = JSON.parse(readFileSync(new URL("mcpb/manifest.json", root), "utf8"));
manifest.version = pkg.version;
writeFileSync(new URL("manifest.json", stage), `${JSON.stringify(manifest, null, 2)}\n`);

for (const file of ["package.json", "package-lock.json", "LICENSE", "README.md"]) {
  cpSync(new URL(file, root), new URL(file, stage));
}
cpSync(new URL("docs/assets/logo-128.png", root), new URL("icon.png", stage));
cpSync(new URL("dist/", root), new URL("dist/", stage), { recursive: true });

// Production dependencies only, and no lifecycle scripts (same rule as the publish job).
// A fixed command string, so it runs through the shell the same way on Windows (npm.cmd) and elsewhere.
execSync("npm ci --omit=dev --ignore-scripts --no-audit --no-fund", { cwd: stage, stdio: "inherit" });

console.log(`Staged steam-mcp ${pkg.version} in mcpb/stage/`);
